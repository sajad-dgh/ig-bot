import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("Zernio v2 isolates sessions, verifies OAuth ownership, persists idempotency and validates raw webhooks", () => {
  const script = String.raw`
    import assert from 'node:assert/strict';
    import { createHmac, randomBytes } from 'node:crypto';
    import { Readable } from 'node:stream';
    import { store } from './src/models/store.ts';
    import { defaultBusiness, defaultPersonality } from './src/models/types.ts';
    const project = { id:'tenant-1',name:'Tenant One',character:'assistant',catalog:[],business:defaultBusiness,personality:defaultPersonality };
    store.setProject(project);
    store.setProject({ ...project,id:'tenant-2',name:'Tenant Two' });
    const calls = [];
    let messageCalls = 0;
    globalThis.fetch = async (url, options) => {
      const parsed = new URL(url);
      calls.push({ url: parsed, options });
      if (parsed.origin === 'https://api.openai.com') return Response.json({ choices:[{message:{content:'AI reply'}}] });
      if (parsed.pathname === '/v2/profiles' && options.method === 'POST')
        return Response.json({ id:'profile-1',externalId:'tenant-1' },{status:201});
      if (parsed.pathname === '/v2/connections' && options.method === 'POST')
        return Response.json({ id:'connection-1',status:'awaiting_authorization',authUrl:'https://www.instagram.com/oauth/authorize?client_id=x' },{status:201});
      if (parsed.pathname === '/v2/connections/connection-1')
        return Response.json({ id:'connection-1',profileId:'profile-1',status:'connected',accountIds:['account-1'] });
      if (parsed.pathname === '/v2/accounts/account-1')
        return Response.json({ id:'account-1',profileId:'profile-1',platform:'instagram',status:'connected',username:'tenant.one',
          platformUserId:'owner-1',permissions:['instagram_business_manage_messages'] });
      if (parsed.pathname === '/v2/conversations/conversation-1')
        return Response.json({ id:'conversation-1',accountId:'account-1',platform:'instagram',participantId:'sender-1' });
      if (parsed.pathname === '/v2/conversations/conversation-1/messages')
        return Response.json({ data:[{ id:'inbound-1',conversationId:'conversation-1',accountId:'account-1',platform:'instagram',direction:'incoming',senderId:'sender-1',message:'hello',createdAt:new Date().toISOString() }],pagination:{nextCursor:null,hasMore:false} });
      if (parsed.pathname === '/v2/messages' && options.method === 'POST') {
        messageCalls++;
        if (messageCalls === 1) return Response.json({ error:{code:'rate_limited'} },{status:429,headers:{'Retry-After':'0'}});
        return Response.json({ messageId:'sent-1' });
      }
      throw new Error('unexpected provider request ' + parsed.href);
    };
    const { startConnection,finishConnection,connectionStatus,zRequest,accountEvent } = await import('./src/services/zernio.ts');
    const started = await startConnection('tenant-1','https://app.example.test/instagram?provider=zernio','connect-op');
    assert.equal(started.status,'awaiting_authorization');
    const profileCall = calls.find(c=>c.url.pathname==='/v2/profiles');
    assert.equal(JSON.parse(profileCall.options.body).externalId,'tenant-1');
    assert.match(profileCall.options.headers['Idempotency-Key'],/^[0-9a-f-]{36}$/);
    const connectBody = JSON.parse(calls.find(c=>c.url.pathname==='/v2/connections').options.body);
    assert.equal(connectBody.profileId,'profile-1');
    assert.deepEqual(connectBody.scopes,['messaging']);
    assert.equal(new URL(started.authUrl).hostname,'www.instagram.com');
    const status = await finishConnection('tenant-1','connection-1');
    assert.equal(status.accounts[0].accountId,'account-1');
    assert.equal(connectionStatus('tenant-2').accounts.length,0);
    await accountEvent('account.disconnected',{accountId:'account-1',profileId:'profile-1'},new Date().toISOString());
    assert.equal(connectionStatus('tenant-1').accounts[0].status,'disconnected');
    await accountEvent('account.connected',{accountId:'account-1',profileId:'profile-1'},new Date().toISOString());
    await zRequest('/messages',{method:'POST',body:{conversationId:'conversation-1',message:'hello'},operation:'durable-message-op'});
    const writes = calls.filter(c=>c.url.pathname==='/v2/messages');
    assert.equal(writes.length,2);
    assert.equal(writes[0].options.headers['Idempotency-Key'],writes[1].options.headers['Idempotency-Key']);

    const secretKey = randomBytes(32);
    process.env.ZERNIO_WEBHOOK_SECRET = 'whsec_' + secretKey.toString('base64');
    const { receiveZernio } = await import('./src/services/zernio-webhooks.ts');
    const event = { id:'evt_abc-123',type:'message.received',apiVersion:2,createdAt:new Date().toISOString(),data:{object:{id:'msg-1',conversationId:'conversation-1',accountId:'account-1',platform:'instagram',direction:'incoming',text:'hello',sender:{id:'sender-1'},sentAt:new Date().toISOString()}} };
    const raw = Buffer.from(JSON.stringify(event));
    const timestamp = String(Math.floor(Date.now()/1000));
    const signature = createHmac('sha256',secretKey).update(event.id+'.'+timestamp+'.').update(raw).digest('base64');
    const headers = {'webhook-id':event.id,'webhook-timestamp':timestamp,'webhook-signature':'v1,'+signature};
    assert.equal(receiveZernio(headers,raw),204);
    assert.equal(receiveZernio(headers,raw),204);
    assert.equal(receiveZernio({...headers,'webhook-signature':'v1,AAAA'},raw),401);
    const testEvent = { id:'evt_test',type:'webhook.test',apiVersion:2,data:{object:{}} };
    const testRaw = Buffer.from(JSON.stringify(testEvent));
    const testSig = createHmac('sha256',secretKey).update(testEvent.id+'.'+timestamp+'.').update(testRaw).digest('base64');
    assert.equal(receiveZernio({'webhook-id':testEvent.id,'webhook-timestamp':timestamp,'webhook-signature':'v1,'+testSig},testRaw),204);
    const { db } = await import('./src/models/store.ts');
    assert.equal(db.prepare('SELECT count(*) AS n FROM zernio_events').get().n,1);
    const { drainZernio } = await import('./src/services/zernio-webhooks.ts');
    await drainZernio();
    assert.equal(db.prepare('SELECT state FROM zernio_events WHERE event_id=?').get(event.id).state,'processed');
    assert.equal(db.prepare("SELECT count(*) AS n FROM zernio_messages WHERE direction='outgoing'").get().n,1);
    await drainZernio();
    assert.equal(calls.filter(c=>c.url.pathname==='/v2/messages').length,3);

    process.env.INSTAGRAM_PROVIDER='zernio';
    const { handleRequest } = await import('./src/index.ts');
    async function request(method,path,body='',headers={}) {
      const req=Object.assign(Readable.from([Buffer.from(body)]),{method,url:path,headers});
      const res={writeHead(status,values={}){this.status=status;this.headers=values;},end(value=''){this.body=value;}};
      await handleRequest(req,res); return res;
    }
    const origin='https://support.example.test';
    const invite=await request('POST','/api/zernio/invite',JSON.stringify({projectId:'tenant-1'}),{authorization:'Bearer fake-admin','content-type':'application/json'});
    assert.equal(invite.status,200);
    const code=JSON.parse(invite.body).code;
    const login=await request('POST','/api/zernio/session',JSON.stringify({code}),{origin,'content-type':'application/json'});
    assert.equal(login.status,200);
    const cookie=login.headers['Set-Cookie'].split(';')[0];
    const own=await request('GET','/api/zernio/status','',{cookie});
    assert.equal(own.status,200);
    assert.equal(JSON.parse(own.body).accounts[0].accountId,'account-1');
    const history=await request('GET','/api/zernio/conversations/conversation-1/messages?accountId=account-1','',{cookie});
    assert.equal(history.status,200);
    assert.equal(JSON.parse(history.body).data[0].id,'inbound-1');
    const manual=await request('POST','/api/zernio/conversations/conversation-1/messages',JSON.stringify({accountId:'account-1',message:'manual reply'}),
      {cookie,origin,'content-type':'application/json','idempotency-key':'550e8400-e29b-41d4-a716-446655440000'});
    assert.equal(manual.status,200);
    const replay=await request('POST','/api/zernio/conversations/conversation-1/messages',JSON.stringify({accountId:'account-1',message:'manual reply'}),
      {cookie,origin,'content-type':'application/json','idempotency-key':'550e8400-e29b-41d4-a716-446655440000'});
    assert.equal(replay.status,200);
    const keyReuse=await request('POST','/api/zernio/conversations/conversation-1/messages',JSON.stringify({accountId:'account-1',message:'different text'}),
      {cookie,origin,'content-type':'application/json','idempotency-key':'550e8400-e29b-41d4-a716-446655440000'});
    assert.equal(keyReuse.status,409);
    assert.equal(calls.filter(c=>c.url.pathname==='/v2/messages').length,4);
    const crossAccount=await request('GET','/api/zernio/conversations/conversation-1/messages?accountId=account-2','',{cookie});
    assert.equal(crossAccount.status,404);
    const switched=await request('GET','/api/zernio/status?projectId=tenant-2','',{cookie});
    assert.equal(switched.status,400);
    const wrongOrigin=await request('POST','/api/zernio/connect','{}',{origin:'https://evil.example','content-type':'application/json','idempotency-key':randomBytes(16).toString('hex')});
    assert.equal(wrongOrigin.status,403);
    console.log('zernio-integration-fixtures-ok');
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    cwd: process.cwd(), encoding: "utf8", timeout: 20_000,
    env: { ...process.env, DB_PATH: ":memory:", SKIP_LISTEN: "1", VERIFY_TOKEN: "fixture", META_APP_SECRET: "meta-fixture",
      OPENAI_API_KEY: "openai-fixture", DATA_FINGERPRINT_SECRET: "fingerprint-fixture", ADMIN_TOKEN: "fake-admin",
      PUBLIC_BASE_URL: "https://support.example.test", ZERNIO_API_KEY: "server-only-fixture" },
  });
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  assert.match(result.stdout, /zernio-integration-fixtures-ok/);
});
