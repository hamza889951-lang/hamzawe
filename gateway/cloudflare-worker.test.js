const assert = require('assert');

(async function main() {
  const workerModule = await import('./cloudflare-worker.mjs');
  const worker = workerModule.default;

  const env = {
    META_APP_SECRET: 'meta-app-secret',
    META_WEBHOOK_VERIFY_TOKEN: 'verify-123',
    HAMZAWE_WEBHOOK_URL: 'https://example.test/apps-script',
    HAMZAWE_GATEWAY_SECRET: 'gateway-secret',
    META_EXPECTED_WABA_ID: 'waba-test-1',
    META_EXPECTED_PHONE_NUMBER_ID: 'phone-test-1'
  };

  const originalFetch = globalThis.fetch;
  const forwarded = [];

  globalThis.fetch = async function(input, init) {
    assert.strictEqual(String(input), env.HAMZAWE_WEBHOOK_URL);
    forwarded.push(JSON.parse(init.body));
    return new Response('OK', { status: 200 });
  };

  try {
    const health = await worker.fetch(
      new Request('https://gateway.example/healthz'),
      env
    );
    assert.strictEqual(health.status, 200);
    assert.deepStrictEqual(await health.json(), { ok: true });

    const challenge = await worker.fetch(
      new Request(
        'https://gateway.example/webhook' +
        '?hub.mode=subscribe' +
        '&hub.verify_token=verify-123' +
        '&hub.challenge=challenge-abc'
      ),
      env
    );
    assert.strictEqual(challenge.status, 200);
    assert.strictEqual(await challenge.text(), 'challenge-abc');

    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: 'waba-test-1',
        changes: [{
          value: {
            metadata: { phone_number_id: 'phone-test-1' },
            messages: [{
              from: '9647001234567',
              id: 'wamid.worker-test-1',
              timestamp: '1779000000',
              type: 'text',
              text: { body: 'مرحبا من Worker' }
            }]
          }
        }]
      }]
    });

    const validSignature =
      'sha256=' +
      await workerModule.hmacHex(
        env.META_APP_SECRET,
        new TextEncoder().encode(body)
      );

    const validPost = await worker.fetch(
      new Request('https://gateway.example/webhook', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': validSignature
        },
        body: body
      }),
      env
    );

    assert.strictEqual(validPost.status, 200);
    assert.deepStrictEqual(await validPost.json(), {
      ok: true,
      forwardedMessages: 1,
      ignoredStatuses: 0
    });

    assert.strictEqual(forwarded.length, 1);
    assert.strictEqual(forwarded[0].gatewayVersion, 'v1');
    assert.strictEqual(forwarded[0].event.messageId, 'wamid.worker-test-1');
    assert.strictEqual(forwarded[0].event.messageType, 'TEXT');
    assert.strictEqual(
      await workerModule.verifyHmacHex(
        env.HAMZAWE_GATEWAY_SECRET,
        JSON.stringify(forwarded[0].event),
        forwarded[0].signature
      ),
      true
    );

    const buttonBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: 'waba-test-1',
        changes: [{
          value: {
            metadata: { phone_number_id: 'phone-test-1' },
            messages: [{
              from: '9647001234567',
              id: 'wamid.worker-button-1',
              timestamp: '1779000002',
              type: 'button',
              button: {
                text: 'تأكيد الحجز',
                payload: 'HAMZAWE_CONFIRM'
              }
            }]
          }
        }]
      }]
    });

    const buttonSignature =
      'sha256=' +
      await workerModule.hmacHex(
        env.META_APP_SECRET,
        new TextEncoder().encode(buttonBody)
      );

    const buttonPost = await worker.fetch(
      new Request('https://gateway.example/webhook', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': buttonSignature
        },
        body: buttonBody
      }),
      env
    );

    assert.strictEqual(buttonPost.status, 200);
    assert.strictEqual((await buttonPost.json()).forwardedMessages, 1);
    assert.strictEqual(forwarded.length, 2);
    assert.strictEqual(forwarded[1].event.messageType, 'BUTTON');
    assert.strictEqual(forwarded[1].event.buttonPayload, 'HAMZAWE_CONFIRM');
    assert.strictEqual(forwarded[1].event.text, 'تأكيد الحجز');

    const interactiveBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: 'waba-test-1',
        changes: [{
          value: {
            metadata: { phone_number_id: 'phone-test-1' },
            messages: [{
              from: '9647001234567',
              id: 'wamid.worker-interactive-1',
              timestamp: '1779000003',
              type: 'interactive',
              interactive: {
                type: 'button_reply',
                button_reply: {
                  id: 'HAMZAWE_START_BOOKING',
                  title: 'حجز موعد'
                }
              }
            }]
          }
        }]
      }]
    });

    const interactiveSignature =
      'sha256=' +
      await workerModule.hmacHex(
        env.META_APP_SECRET,
        new TextEncoder().encode(interactiveBody)
      );

    const interactivePost = await worker.fetch(
      new Request('https://gateway.example/webhook', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': interactiveSignature
        },
        body: interactiveBody
      }),
      env
    );

    assert.strictEqual(interactivePost.status, 200);
    assert.strictEqual((await interactivePost.json()).forwardedMessages, 1);
    assert.strictEqual(forwarded.length, 3);
    assert.strictEqual(forwarded[2].event.messageType, 'INTERACTIVE_BUTTON');
    assert.strictEqual(forwarded[2].event.buttonPayload, 'HAMZAWE_START_BOOKING');
    assert.strictEqual(forwarded[2].event.text, 'حجز موعد');

    const listBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: 'waba-test-1',
        changes: [{
          value: {
            metadata: { phone_number_id: 'phone-test-1' },
            messages: [{
              from: '9647001234567',
              id: 'wamid.worker-list-1',
              timestamp: '1779000004',
              type: 'interactive',
              interactive: {
                type: 'list_reply',
                list_reply: {
                  id: 'DOCTOR_TEMPORARY_AVAILABILITY',
                  title: 'إغلاق / فتح مؤقت',
                  description: 'اختر نوع الإجراء'
                }
              }
            }]
          }
        }]
      }]
    });

    const listSignature =
      'sha256=' +
      await workerModule.hmacHex(
        env.META_APP_SECRET,
        new TextEncoder().encode(listBody)
      );

    const listPost = await worker.fetch(
      new Request('https://gateway.example/webhook', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': listSignature
        },
        body: listBody
      }),
      env
    );

    assert.strictEqual(listPost.status, 200);
    assert.strictEqual((await listPost.json()).forwardedMessages, 1);
    assert.strictEqual(forwarded.length, 4);
    assert.strictEqual(forwarded[3].event.messageType, 'INTERACTIVE_LIST');
    assert.strictEqual(forwarded[3].event.buttonPayload, 'DOCTOR_TEMPORARY_AVAILABILITY');
    assert.strictEqual(forwarded[3].event.text, 'إغلاق / فتح مؤقت');


    // An event routed to another WABA/phone must be rejected before forwarding.
    const wrongIdentityBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: 'another-waba',
        changes: [{
          value: {
            metadata: { phone_number_id: 'another-phone' },
            messages: [{
              from: '9647001234567',
              id: 'wamid.wrong-instance',
              timestamp: '1779000005',
              type: 'text',
              text: { body: 'must not be forwarded' }
            }]
          }
        }]
      }]
    });
    const wrongIdentitySignature = 'sha256=' + await workerModule.hmacHex(
      env.META_APP_SECRET,
      new TextEncoder().encode(wrongIdentityBody)
    );
    const beforeWrongIdentity = forwarded.length;
    const wrongIdentityPost = await worker.fetch(
      new Request('https://gateway.example/webhook', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': wrongIdentitySignature
        },
        body: wrongIdentityBody
      }),
      env
    );
    assert.strictEqual(wrongIdentityPost.status, 403);
    assert.deepStrictEqual(await wrongIdentityPost.json(), {
      error: 'META_WEBHOOK_INSTANCE_IDENTITY_MISMATCH'
    });
    assert.strictEqual(forwarded.length, beforeWrongIdentity);

    const badPost = await worker.fetch(
      new Request('https://gateway.example/webhook', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': validSignature + '00'
        },
        body: body
      }),
      env
    );
    assert.strictEqual(badPost.status, 401);
    assert.deepStrictEqual(await badPost.json(), {
      error: 'INVALID_META_SIGNATURE'
    });

    const statusBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: 'waba-test-1',
        changes: [{
          value: {
            metadata: { phone_number_id: 'phone-test-1' },
            statuses: [{
              id: 'wamid.status-1',
              status: 'delivered',
              recipient_id: '9647001234567',
              timestamp: '1779000001'
            }]
          }
        }]
      }]
    });

    const statusSignature =
      'sha256=' +
      await workerModule.hmacHex(
        env.META_APP_SECRET,
        new TextEncoder().encode(statusBody)
      );

    const statusPost = await worker.fetch(
      new Request('https://gateway.example/webhook', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': statusSignature
        },
        body: statusBody
      }),
      env
    );
    assert.strictEqual(statusPost.status, 200);
    assert.deepStrictEqual(await statusPost.json(), {
      ok: true,
      forwardedMessages: 0,
      ignoredStatuses: 1
    });
    assert.strictEqual(forwarded.length, 4);

    console.log('PASS: Cloudflare Worker gateway — health, Meta verification, signature, forwarding, HMAC envelope, and status isolation');
  } finally {
    globalThis.fetch = originalFetch;
  }
})().catch(function(error) {
  console.error('FAIL: Cloudflare Worker gateway — ' + (error && error.stack ? error.stack : error));
  process.exitCode = 1;
});
