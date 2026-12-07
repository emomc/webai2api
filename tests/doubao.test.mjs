import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { chromium, firefox } from 'playwright-core';
import {
    DOUBAO_MODEL_NAMES, DOUBAO_SELECTORS, manifest, parseSSEResponse, selectDoubaoModel, uploadDoubaoImages,
    waitForDoubaoInput, sendDoubaoPrompt, createDoubaoReplyWaiter
} from '../src/backend/adapter/doubao_text.js';

test('Doubao model names match both menu generations without selecting the wrong mode', () => {
    for (const label of ['Fast Solves most questions', '\u5feb\u901f \u9002\u7528\u4e8e\u5927\u90e8\u5206\u60c5\u51b5',
        '\u8c46\u5305 \u5feb\u901f']) {
        assert.match(label, DOUBAO_MODEL_NAMES.seed);
        assert.doesNotMatch(label, DOUBAO_MODEL_NAMES['seed-pro']);
    }
    assert.match('\u8c46\u5305 \u4e13\u5bb6', DOUBAO_MODEL_NAMES['seed-pro']);
    assert.match('Think Solves more complex problems', DOUBAO_MODEL_NAMES['seed-thinking']);
    assert.doesNotMatch('\u8c46\u5305 \u4e13\u5bb6', DOUBAO_MODEL_NAMES['seed-thinking']);
});

const sse = events => events.map(([event, data]) => `event: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`).join('');
const block = (text, extra = {}) => ({
    block_type: 10000, block_id: 'answer-block', content: { text_block: { text } }, ...extra,
});

test('Doubao upstream rate limits fail immediately without exposing remote messages or accepting partial text', () => {
    const body = sse([
        ['CHUNK_DELTA', { text: 'partial answer' }],
        ['STREAM_ERROR', { error_code: 710022004, error_msg: 'rate limited private-session-secret' }],
        ['SSE_REPLY_END', { end_type: 3 }],
    ]);
    const result = parseSSEResponse(body, false);
    assert.equal(result.code, 'RATE_LIMITED');
    assert.equal(result.retryable, false);
    assert.equal(result.upstreamCode, '710022004');
    assert.equal(result.text, undefined);
    assert.doesNotMatch(result.error, /private-session-secret|partial answer/);
});

test('Doubao abnormal, truncated and empty streams are not accepted as answers', () => {
    for (const events of [
        [['CHUNK_DELTA', { text: 'partial' }], ['SSE_REPLY_END', { end_type: 3 }]],
        [['CHUNK_DELTA', { text: 'partial' }], ['SSE_REPLY_END', { end_type: 2 }]],
        [['CHUNK_DELTA', { text: 'partial' }]],
        [['SSE_REPLY_END', { end_type: 1 }]],
        [1, 2, 3].map(end_type => ['SSE_REPLY_END', { end_type }]),
        [['CHUNK_DELTA', { text: 'partial' }], ['SSE_REPLY_END', { end_type: 1 }],
            ['SSE_REPLY_END', { end_type: 99 }]],
    ]) {
        const result = parseSSEResponse(sse(events), false, { requireComplete: true });
        assert.equal(result.code, 'HTTP_ERROR');
        assert.equal(result.text, undefined);
    }
});

test('Doubao message, answer and session completion retain the completed response', () => {
    const answer = '{"images":[{"id":"image_1","readable":true,"text":"x > 1"}]}';
    for (const tail of [[2], [3], [2, 3]]) {
        const diagnostics = [];
        const result = parseSSEResponse(sse([
            ['STREAM_MSG_NOTIFY', { content: { content_block: [block('{"')] } }],
            ['CHUNK_DELTA', { text: answer.slice(2) }],
            ['SSE_REPLY_END', { end_type: 1, msg_finish_attr: { brief: answer } }],
            ...tail.map(end_type => ['SSE_REPLY_END', { end_type }]),
        ]), false, { requireComplete: true, onDiagnostic: value => diagnostics.push(value) });
        assert.deepEqual(result, { text: answer, reasoning: '' });
        assert.deepEqual(diagnostics, [{
            endTypes: [1, ...tail], messageComplete: true, responseChars: answer.length,
            reasoningChars: 0, accepted: true, code: null
        }]);
        assert.doesNotMatch(JSON.stringify(diagnostics), /readable|image_1|x > 1/);
    }
});

test('Doubao lifecycle events cannot replace missing content or hide actual upstream errors', () => {
    const answer = '{"Answer":["B"]}';
    const success = [
        ['CHUNK_DELTA', { text: answer }],
        ['SSE_REPLY_END', { end_type: 1 }],
        ['SSE_REPLY_END', { end_type: 2, answer_finish_attr: {} }],
    ];
    const result = parseSSEResponse(sse([
        ...success,
        ['CHUNK_DELTA', { text: 'post-answer suggestion, not response text' }],
        ['SSE_REPLY_END', { end_type: 3 }],
    ]), false, { requireComplete: true });
    assert.equal(result.text, answer);
    const failed = parseSSEResponse(sse([
        ...success,
        ['STREAM_ERROR', { error_code: 710022004 }],
        ['SSE_REPLY_END', { end_type: 3 }],
    ]), false, { requireComplete: true });
    assert.equal(failed.code, 'RATE_LIMITED');
    assert.equal(failed.text, undefined);
    assert.equal(parseSSEResponse(sse([
        ['SSE_REPLY_END', { end_type: 1, msg_finish_attr: { brief: answer } }],
        ['SSE_REPLY_END', { end_type: 2 }],
        ['SSE_REPLY_END', { end_type: 3 }],
    ]), false, { requireComplete: true }).text, answer);
});

test('Doubao reads standard SSE multiline data, comments and CRLF', () => {
    const body = '\uFEFF: keepalive\r\n'
        + 'event: CHUNK_DELTA\r\n: another comment\r\n'
        + 'data: {\r\ndata: "text":"complete"\r\ndata: }\r\n\r\n'
        + 'event: SSE_REPLY_END\r\ndata: {"end_type":1}\r\n\r\n';
    assert.deepEqual(parseSSEResponse(body, false, { requireComplete: true }),
        { text: 'complete', reasoning: '' });
});

test('Doubao reply errors, success, cancellation and page closure release every listener', async t => {
    for (const [name, status, body, contentType, code] of [
        ['rate limit stream', 200, sse([['STREAM_ERROR', { error_code: 710022004 }]]),
            'text/event-stream', 'RATE_LIMITED'],
        ['HTTP rate limit', 429, '', 'application/json', 'RATE_LIMITED'],
        ['HTTP server failure', 502, '', 'text/html', 'HTTP_ERROR'],
        ['HTTP login failure', 401, '', 'text/html', 'AUTH_REQUIRED'],
        ['JSON failure', 200, '{"error_code":710022004}', 'application/json', 'RATE_LIMITED'],
        ['invalid response', 200, '<html>not an answer</html>', 'text/html', 'HTTP_ERROR'],
        ['success', 200, sse([
            ['CHUNK_DELTA', { text: '{"Answer":["B"]}' }],
            ['SSE_REPLY_END', { end_type: 1 }],
            ['SSE_REPLY_END', { end_type: 2, answer_finish_attr: {} }],
            ['SSE_REPLY_END', { end_type: 3 }],
        ]), 'text/event-stream', undefined],
    ]) await t.test(name, async () => {
        const page = new EventEmitter();
        const waiter = createDoubaoReplyWaiter(page, { waitTimeout: 1000 });
        page.emit('response', {
            url: () => 'https://example.invalid/chat/completion', status: () => status,
            headers: () => ({ 'content-type': contentType }), text: async () => body,
        });
        const result = await waiter.promise;
        assert.equal(result.code, code);
        if (!code) assert.equal(result.text, '{"Answer":["B"]}');
        assert.equal(page.listenerCount('response'), 0);
        assert.equal(page.listenerCount('close'), 0);
        waiter.cancel();
    });
    for (const cancel of [false, true]) {
        const page = new EventEmitter();
        const waiter = createDoubaoReplyWaiter(page, { waitTimeout: 1000 });
        if (cancel) waiter.cancel();
        else page.emit('close');
        assert.equal((await waiter.promise).code, 'PAGE_CLOSED');
        assert.equal(page.listenerCount('response'), 0);
        assert.equal(page.listenerCount('close'), 0);
    }
});

test('Doubao reply body failures and deadlines fail closed without waiting for another response', async () => {
    const page = new EventEmitter();
    const waiter = createDoubaoReplyWaiter(page, { waitTimeout: 1000 });
    page.emit('response', {
        url: () => 'https://example.invalid/chat/completion', status: () => 200,
        headers: () => ({ 'content-type': 'text/event-stream' }),
        text: async () => { throw new Error('private transport details'); },
    });
    const result = await waiter.promise;
    assert.equal(result.code, 'NETWORK_ERROR');
    assert.doesNotMatch(result.error, /private transport details/);
    const timed = createDoubaoReplyWaiter(page, { waitTimeout: 10 });
    assert.equal((await timed.promise).code, 'TIMEOUT_ERROR');
    assert.equal(page.listenerCount('response'), 0);
});

test('Doubao initial notification, block patch and text deltas retain the entire JSON answer', () => {
    const answer = '{"Answer":["B. 5"]}';
    const result = parseSSEResponse(sse([
        ['FULL_MSG_NOTIFY', { message: { content: 'This is user input, not the answer' } }],
        ['STREAM_MSG_NOTIFY', { content: { content_block: [block('{"')] } }],
        ['STREAM_CHUNK', { patch_op: [
            { patch_object: 1, patch_value: { content_block: [block('Answer')] } },
        ] }],
        ['CHUNK_DELTA', { text: '":["B. 5"]}' }],
        ['STREAM_CHUNK', { patch_op: [{ patch_object: 111, patch_value: { tts_content: answer } }] }],
        ['SSE_REPLY_END', { end_type: 1, msg_finish_attr: { brief: answer } }],
    ]), false);
    assert.deepEqual(result, { text: answer, reasoning: '' });
    assert.deepEqual(JSON.parse(result.text), { Answer: ['B. 5'] });
});

test('Doubao complete initial text is not duplicated by the final summary', () => {
    const answer = '{"Answer":["C"]}';
    assert.equal(parseSSEResponse(sse([
        ['STREAM_MSG_NOTIFY', { content: { content_block: [block(answer, { parent_id: null })] } }],
        ['SSE_REPLY_END', { end_type: 1, msg_finish_attr: { brief: answer } }],
    ]), false).text, answer);
    assert.equal(parseSSEResponse(sse([
        ['CHUNK_DELTA', { text: answer }],
    ]), false).text, answer);
    assert.equal(parseSSEResponse(sse([
        ['SSE_REPLY_END', { end_type: 1, msg_finish_attr: { brief: answer } }],
    ]), false).text, answer);
});

test('Doubao reasoning blocks never become part of the answer JSON', () => {
    const body = sse([
        ['STREAM_MSG_NOTIFY', { content: { content_block: [
            { block_type: 10040, block_id: 'thinking', content: { thinking_block: {} } },
            block('Check ', { parent_id: 'thinking' }),
        ] } }],
        ['CHUNK_DELTA', { text: 'the image.' }],
        ['STREAM_CHUNK', { patch_op: [
            { patch_object: 1, patch_value: { content_block: [
                { block_type: 10040, block_id: 'thinking', is_finish: true },
                block('{"Answer":'),
            ] } },
        ] }],
        ['CHUNK_DELTA', { text: '["B"]}' }],
    ]);
    assert.deepEqual(parseSSEResponse(body, true), {
        text: '{"Answer":["B"]}', reasoning: 'Check the image.',
    });
    assert.deepEqual(parseSSEResponse(body, false), {
        text: '{"Answer":["B"]}', reasoning: '',
    });
});

const executable = process.env.WEBAI_TEST_BROWSER || (process.platform === 'win32'
    ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
    : '/opt/webai/camoufox/camoufox');

test('Doubao composer compatibility and authentication with an isolated browser',
    { skip: !fs.existsSync(executable) }, async t => {
        const engine = process.platform === 'win32' ? chromium : firefox;
        const browser = await engine.launch({ executablePath: executable, headless: true });
        try {
            const page = await browser.newPage();
            for (const [name, html, selector] of [
                ['legacy', '<textarea class="semi-input-textarea"></textarea>', 'textarea'],
                ['modern placeholder', '<textarea data-testid="chat_input_input"></textarea>', 'textarea'],
                ['modern editor', '<div data-testid="chat_input_input"><div contenteditable="true"></div></div>',
                    '[contenteditable="true"]'],
                ['hidden legacy', '<textarea class="semi-input-textarea" hidden></textarea>'
                    + '<textarea data-testid="chat_input_input"></textarea>', '[data-testid="chat_input_input"]'],
            ]) {
                await t.test(`${name} resolves only the visible editable input`, async () => {
                    await page.setContent(html);
                    const input = await waitForDoubaoInput(page);
                    await input.fill('Offline draft; never sent.');
                    assert.equal(await page.locator(selector).first().evaluate(
                        element => element.value ?? element.textContent
                    ), 'Offline draft; never sent.');
                });
            }
            await t.test('locator survives the textarea changing into a rich text editor', async () => {
                await page.setContent('<textarea data-testid="chat_input_input"></textarea>');
                const input = await waitForDoubaoInput(page);
                await page.evaluate(() => {
                    document.body.innerHTML = '<div data-testid="chat_input_input">'
                        + '<div class="tiptap ProseMirror" contenteditable="true"></div></div>';
                });
                await input.fill('Still an offline draft.');
                assert.equal(await page.locator('[contenteditable="true"]').textContent(), 'Still an offline draft.');
            });
            await t.test('modern upload and both send buttons resolve without the old engine container', async () => {
                await page.setContent('<button data-testid="upload_file_button">Upload</button>'
                    + '<button id="flow-end-msg-send" data-testid="chat_input_send_button">Send</button>');
                assert.equal(await page.locator(DOUBAO_SELECTORS.upload).count(), 1);
                assert.equal(await page.locator(DOUBAO_SELECTORS.send).count(), 1);
            });
            await t.test('sending from an animated composer clicks exactly once without a stability wait', async () => {
                await page.setContent('<style>@keyframes moving { from { transform: translateX(0); } '
                    + 'to { transform: translateX(5px); } } button { animation: moving 0.1s infinite alternate; }</style>'
                    + '<button data-testid="chat_input_send_button" '
                    + 'onclick="this.dataset.sentCount=Number(this.dataset.sentCount||0)+1">Send</button>');
                await sendDoubaoPrompt(page);
                assert.equal(await page.locator('button').getAttribute('data-sent-count'), '1');
            });
            await t.test('upstream rate limiting cools down only that browser context without another send', async () => {
                const context = await browser.newContext();
                const limited = await context.newPage();
                const closeListeners = limited.listenerCount('close');
                const responseListeners = limited.listenerCount('response');
                const requests = [];
                await limited.route('**/*', async route => {
                    const pathname = new URL(route.request().url()).pathname;
                    requests.push(pathname);
                    await route.fulfill(pathname === '/chat/completion' ? {
                        contentType: 'text/event-stream',
                        body: sse([
                            ['STREAM_ERROR', { error_code: 710022004, error_msg: 'rate limited' }],
                            ['SSE_REPLY_END', { end_type: 3 }],
                        ]),
                    } : {
                        contentType: 'text/html',
                        body: '<textarea data-testid="chat_input_input"></textarea>'
                            + '<button data-testid="chat_input_action_model">Fast</button>'
                            + '<button data-testid="chat_input_send_button" '
                            + 'onclick="fetch(\'/chat/completion\', {method:\'POST\'})">Send</button>',
                    });
                });
                try {
                    const config = { backend: { pool: { waitTimeout: 5000 } } };
                    const first = await manifest.generate({ page: limited, config },
                        'Synthetic offline request. No external request is made.', [], 'seed');
                    assert.equal(first.code, 'RATE_LIMITED');
                    const count = requests.length;
                    const second = await manifest.generate({ page: limited, config },
                        'must-not-be-sent', [], 'seed-pro');
                    assert.equal(second.code, 'RATE_LIMITED');
                    assert.equal(requests.length, count);
                    assert.equal(requests.filter(pathname => pathname === '/chat/completion').length, 1);
                    assert.equal(limited.listenerCount('response'), responseListeners);
                    assert.equal(limited.listenerCount('close'), closeListeners);
                } finally {
                    await context.close();
                }
            });
            await t.test('complete browser generation accepts the normal three lifecycle endings once', async () => {
                const context = await browser.newContext();
                const completePage = await context.newPage();
                let sent = 0;
                await completePage.route('**/*', async route => {
                    const pathname = new URL(route.request().url()).pathname;
                    if (pathname === '/chat/completion') {
                        sent++;
                        await route.fulfill({
                            contentType: 'text/event-stream',
                            body: sse([
                                ['CHUNK_DELTA', { text: '{"Answer":["B"]}' }],
                                ['SSE_REPLY_END', { end_type: 1 }],
                                ['SSE_REPLY_END', { end_type: 2, answer_finish_attr: {} }],
                                ['SSE_REPLY_END', { end_type: 3 }],
                            ]),
                        });
                    } else {
                        await route.fulfill({
                            contentType: 'text/html',
                            body: '<textarea data-testid="chat_input_input"></textarea>'
                                + '<button data-testid="chat_input_action_model">Fast</button>'
                                + '<button data-testid="chat_input_send_button" '
                                + 'onclick="fetch(\'/chat/completion\', {method:\'POST\'})">Send</button>',
                        });
                    }
                });
                try {
                    const result = await manifest.generate(
                        { page: completePage, config: { backend: { pool: { waitTimeout: 5000 } } } },
                        'Offline synthetic request; no remote service is contacted.', [], 'seed'
                    );
                    assert.deepEqual(result, { text: '{"Answer":["B"]}' });
                    assert.equal(sent, 1);
                } finally {
                    await context.close();
                }
            });
            await t.test('the already selected model does not open the menu', async () => {
                await page.setContent('<button data-testid="chat_input_action_model" '
                    + 'onclick="window.unexpectedClick = true">Fast</button>');
                await selectDoubaoModel(page, 'seed');
                assert.equal(await page.evaluate(() => window.unexpectedClick), undefined);
            });
            await t.test('model confirmation waits for the delayed control without clicking conversation mode', async () => {
                await page.setContent('<button data-testid="chat_input_action_mode" '
                    + 'onclick="window.wrongMenuOpened = true">Conversation</button>');
                await page.evaluate(() => {
                    setTimeout(() => {
                        const button = document.createElement('button');
                        button.dataset.testid = 'chat_input_action_model';
                        button.textContent = 'Fast';
                        document.body.append(button);
                    }, 150);
                });
                await selectDoubaoModel(page, 'seed');
                assert.equal(await page.evaluate(() => window.wrongMenuOpened), undefined);
                assert.equal(await page.locator('[data-testid="chat_input_action_model"]').textContent(), 'Fast');
            });
            await t.test('model switching closes the selected menu item', async () => {
                await page.setContent('<button data-testid="chat_input_action_model" '
                    + 'onclick="document.querySelector(\'[role=menuitem]\').hidden=false">Fast</button>'
                    + '<div role="menuitem" hidden onclick="this.hidden=true;'
                    + 'document.querySelector(\'button\').textContent=\'Pro\'">Pro</div>');
                await selectDoubaoModel(page, 'seed-pro');
                assert.equal(await page.getByRole('menuitem').isVisible(), false);
                assert.equal(await page.locator('button').textContent(), 'Pro');
            });
            await t.test('an unknown mode or missing selector fails before sending', async () => {
                await page.setContent('<textarea data-testid="chat_input_input"></textarea>');
                await assert.rejects(selectDoubaoModel(page, 'not-a-mode'), /MODEL_UNAVAILABLE/);
                await assert.rejects(selectDoubaoModel(page, 'seed'), /MODEL_UNAVAILABLE/);
                await page.setContent('<button data-testid="chat_input_action_model" hidden>Fast</button>');
                await assert.rejects(selectDoubaoModel(page, 'seed'), /MODEL_UNAVAILABLE/);
            });
            await t.test('a menu click that leaves the wrong mode selected fails closed', async () => {
                await page.setContent('<button data-testid="chat_input_action_model" '
                    + 'onclick="document.querySelector(\'[role=menuitem]\').hidden=false">Fast</button>'
                    + '<div role="menuitem" hidden onclick="this.hidden=true">Pro</div>');
                await assert.rejects(selectDoubaoModel(page, 'seed-pro'), /MODEL_UNAVAILABLE/);
                assert.equal(await page.locator('button').textContent(), 'Fast');
            });
            await t.test('logged-in hidden input uploads every image without opening a chooser', async () => {
                const uploadPage = await browser.newPage();
                const response = (url, json, method = 'GET') => ({
                    status: () => 200, url: () => url,
                    request: () => ({ method: () => method }),
                    json: async () => json,
                    finished: async () => null,
                });
                try {
                    await uploadPage.setContent(
                        '<button data-testid="upload_file_button" onclick="window.menuOpened=true">+</button>'
                        + '<input type="file" data-testid="upload-file-input" multiple hidden>',
                    );
                    let chooserOpened = false;
                    uploadPage.on('filechooser', () => { chooserOpened = true; });
                    const listeners = uploadPage.listenerCount('response');
                    const pending = uploadDoubaoImages(uploadPage, [
                        { name: 'one.png', mimeType: 'image/png', buffer: Buffer.from('offline-image-1') },
                        { name: 'two.png', mimeType: 'image/png', buffer: Buffer.from('offline-image-2') },
                    ], { strictImages: true });
                    pending.catch(() => {});
                    await uploadPage.waitForFunction(() => document.querySelector('input').files.length === 2);
                    const paths = ['practice-image-0.png', 'practice-image-1.png'];
                    uploadPage.emit('response', response(
                        'https://upload.example.invalid/?Action=ApplyImageUpload',
                        { Result: { UploadAddress: { StoreInfos: paths.map(StoreUri => ({ StoreUri })) } } },
                    ));
                    for (const path of paths) {
                        uploadPage.emit('response', response(
                            `https://upload.example.invalid/${path}`, null, 'POST',
                        ));
                    }
                    await pending;
                    assert.equal(await uploadPage.locator('input').evaluate(element => element.files.length), 2);
                    assert.equal(await uploadPage.evaluate(() => window.menuOpened), undefined);
                    assert.equal(chooserOpened, false);
                    assert.equal(uploadPage.listenerCount('response'), listeners);
                } finally {
                    await uploadPage.close();
                }
            });
            await t.test('unconfirmed images fail closed and remove response listeners', async () => {
                const uploadPage = await browser.newPage();
                await uploadPage.setContent('<input type="file" data-testid="upload-file-input" multiple hidden>');
                const listeners = uploadPage.listenerCount('response');
                let settled = false;
                const pending = uploadDoubaoImages(uploadPage, [
                    { name: 'one.png', mimeType: 'image/png', buffer: Buffer.from('not-sent') },
                ], { strictImages: true });
                pending.finally(() => { settled = true; }).catch(() => {});
                await uploadPage.waitForFunction(() => document.querySelector('input').files.length === 1);
                assert.equal(settled, false);
                await uploadPage.close();
                await assert.rejects(pending, /IMAGE_UPLOAD_FAILED/);
                assert.equal(uploadPage.listenerCount('response'), listeners);
            });
            await t.test('the upload menu can lazily mount the hidden file input', async () => {
                const uploadPage = await browser.newPage();
                try {
                    await uploadPage.setContent('<button data-testid="upload_file_button" aria-haspopup="menu" '
                        + 'onclick="const input=document.createElement(\'input\'); input.type=\'file\';'
                        + 'input.dataset.testid=\'upload-file-input\'; input.hidden=true;'
                        + 'document.body.append(input);">+</button>');
                    const pending = uploadDoubaoImages(uploadPage, [
                        { name: 'one.png', mimeType: 'image/png', buffer: Buffer.from('not-sent') },
                    ], { strictImages: true });
                    pending.catch(() => {});
                    await uploadPage.waitForFunction(() => document.querySelector('input')?.files.length === 1);
                    await uploadPage.close();
                    await assert.rejects(pending, /IMAGE_UPLOAD_FAILED/);
                } finally {
                    if (!uploadPage.isClosed()) await uploadPage.close();
                }
            });
            await t.test('session restoration can remove the temporary login button', async () => {
                await page.setContent('<button data-testid="to_login_button">Login</button>'
                    + '<textarea data-testid="chat_input_input"></textarea>');
                await page.evaluate(() => {
                    setTimeout(() => document.querySelector('[data-testid="to_login_button"]').remove(), 50);
                });
                await (await waitForDoubaoInput(page)).fill('Session restored; never sent.');
            });
            await t.test('logged-out generation returns a non-retryable login error before uploading or typing', async () => {
                const requests = [];
                await page.route('**/*', async route => {
                    requests.push(route.request().url());
                    await route.fulfill({
                        contentType: 'text/html',
                        body: '<button data-testid="to_login_button">Login</button>'
                            + '<textarea data-testid="chat_input_input"></textarea>',
                    });
                });
                const result = await manifest.generate(
                    { page, config: {} }, 'PRIVATE_DRAFT_NOT_SENT', ['private-image.png'], 'seed',
                    { strictImages: true },
                );
                assert.equal(result.code, 'AUTH_REQUIRED');
                assert.equal(result.retryable, false);
                assert.match(result.error, /AUTH_REQUIRED/);
                assert.doesNotMatch(result.error, /PRIVATE_DRAFT|private-image/);
                assert.equal(await page.locator('textarea').inputValue(), '');
                assert.deepEqual(requests, ['https://www.doubao.com/chat/']);
            });
        } finally {
            await browser.close();
        }
    });
