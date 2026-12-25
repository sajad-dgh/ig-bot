import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("verified OTP creates an HttpOnly customer session and server-owned project binding", () => {
  const script = String.raw`
    import assert from 'node:assert/strict';
    import { Readable } from 'node:stream';
    import { store } from './src/models/store.ts';
    import { defaultBusiness, defaultPersonality } from './src/models/types.ts';
    store.setProject({id:'existing-project',name:'Existing',character:'assistant',catalog:[],business:defaultBusiness,personality:defaultPersonality});
    const sentCodes = [];
    globalThis.fetch = async (url) => {
      const parsed = new URL(url);
      assert.equal(parsed.hostname,'api.kavenegar.com');
      assert.match(parsed.pathname,/\/verify\/lookup\.json$/);
      sentCodes.push({phone:parsed.searchParams.get('receptor'),code:parsed.searchParams.get('token')});
      return Response.json({return:{status:200,message:'accepted'}});
    };
    process.env.INSTAGRAM_PROVIDER='zernio';
    const { handleRequest } = await import('./src/index.ts');
    const { isTrustedDashboardOrigin,resolveAuthenticatedCustomer } = await import('./src/services/auth.ts');
    const origin='https://app.example.test';
    assert.equal(isTrustedDashboardOrigin({headers:{origin:'https://www.app.example.test',host:'www.app.example.test'}},origin),true);
    assert.equal(isTrustedDashboardOrigin({headers:{origin:'https://evil.example.test',host:'app.example.test'}},origin),false);
    async function request(method,path,body='',headers={}) {
      const req=Object.assign(Readable.from([Buffer.from(body)]),{method,url:path,headers,socket:{remoteAddress:'127.0.0.1'}});
      const res={writeHead(status,values={}){this.status=status;this.headers=values;},end(value=''){this.body=value;}};
      await handleRequest(req,res); return res;
    }
    const jsonHeaders={origin,'content-type':'application/json'};

    const missingAdmin=await request('POST','/api/auth/invitations',JSON.stringify({phoneNumber:'09120000000',projectId:'existing-project'}),{...jsonHeaders});
    assert.equal(missingAdmin.status,403);
    const invitation=await request('POST','/api/auth/invitations',JSON.stringify({phoneNumber:'09120000000',projectId:'existing-project'}),
      {...jsonHeaders,authorization:'Bearer test-admin'});
    assert.equal(invitation.status,200);

    const requested=await request('POST','/api/auth/otp/request',JSON.stringify({phoneNumber:'09120000000'}),jsonHeaders);
    assert.equal(requested.status,200);
    assert.equal(JSON.parse(requested.body).isSimulated,false);
    assert.equal('demoOtpCode' in JSON.parse(requested.body),false);
    assert.equal(sentCodes.length,1);
    const limited=await request('POST','/api/auth/otp/request',JSON.stringify({phoneNumber:'09120000000'}),jsonHeaders);
    assert.equal(limited.status,429);

    const wrong=await request('POST','/api/auth/otp/verify',JSON.stringify({phoneNumber:'09120000000',code:'00000'}),jsonHeaders);
    assert.equal(wrong.status,401);
    const login=await request('POST','/api/auth/otp/verify',JSON.stringify({phoneNumber:'09120000000',code:sentCodes[0].code}),jsonHeaders);
    assert.equal(login.status,200);
    const session=JSON.parse(login.body);
    assert.equal(session.isSimulated,false);
    assert.equal(session.token,'');
    assert.equal(session.user.phoneNumber,'09120000000');
    assert.equal('projectId' in session.user,false);
    const setCookie=Array.isArray(login.headers['Set-Cookie'])?login.headers['Set-Cookie'][0]:login.headers['Set-Cookie'];
    assert.match(setCookie,/__Host-6ft-session=.*HttpOnly.*Secure.*SameSite=Lax/);
    const cookie=setCookie.split(';')[0];

    const { db }=await import('./src/models/store.ts');
    const owned=resolveAuthenticatedCustomer({headers:{cookie}});
    assert.equal(owned.projectId,'existing-project');
    const status=await request('GET','/api/zernio/status','',{cookie});
    assert.equal(status.status,200);
    assert.equal(JSON.parse(status.body).authenticated,true);
    assert.equal('projectId' in JSON.parse(status.body),false);
    const pages=await request('GET','/api/pages','',{cookie});
    assert.equal(JSON.parse(pages.body).pages.length,1);
    assert.equal(JSON.parse(pages.body).pages[0].projectId,'existing-project');
    assert.match(JSON.parse(pages.body).pages[0].pageId,/^zernio:/);
    const business=await request('GET','/api/business/profile?projectId=existing-project','',{cookie});
    assert.equal(business.status,200);
    const anonymousBusiness=await request('GET','/api/business/profile?projectId=existing-project','',{});
    assert.equal(anonymousBusiness.status,403);
    const businessSwitch=await request('GET','/api/business/profile?projectId=other-project','',{cookie});
    assert.equal(businessSwitch.status,409);
    const updateBusiness=await request('PUT','/api/business/profile',JSON.stringify({...defaultBusiness,businessName:'Tenant Business'}),
      {...jsonHeaders,cookie});
    assert.equal(updateBusiness.status,200);
    const settings=await request('PUT','/api/assistant/settings',JSON.stringify({isActive:true,respondToDms:true,respondToStoryReplies:false,offHoursAutoNotice:true}),
      {...jsonHeaders,cookie});
    assert.equal(settings.status,200);
    const settingsScope=await request('PUT','/api/assistant/settings',JSON.stringify({isActive:true,respondToDms:true,respondToStoryReplies:false,offHoursAutoNotice:true,projectId:'other-project'}),
      {...jsonHeaders,cookie});
    assert.equal(settingsScope.status,400);
    const projects=await request('GET','/api/projects','',{cookie});
    assert.equal(JSON.parse(projects.body).projects.length,1);
    assert.equal(JSON.parse(projects.body).projects[0].id,'existing-project');
    const attemptedSwitch=await request('GET','/api/zernio/status?projectId=other-project','',{cookie});
    assert.equal(attemptedSwitch.status,400);
    const fakeBearer=await request('GET','/api/zernio/status','',{authorization:'Bearer test-admin'});
    assert.equal(fakeBearer.status,401);
    const clientProject=await request('POST','/api/auth/otp/verify',JSON.stringify({phoneNumber:'09120000000',code:'12345',projectId:'other-project'}),jsonHeaders);
    assert.equal(clientProject.status,400);

    await request('POST','/api/auth/logout','{}',{...jsonHeaders,cookie});
    assert.equal(resolveAuthenticatedCustomer({headers:{cookie}}),undefined);
    const expired=await request('GET','/api/auth/session','',{cookie});
    assert.equal(expired.status,401);
    assert.equal(db.prepare('SELECT count(*) AS n FROM customer_accounts').get().n,1);

    const newPhone='09120000001';
    assert.equal((await request('POST','/api/auth/otp/request',JSON.stringify({phoneNumber:newPhone}),jsonHeaders)).status,200);
    const unassigned=await request('POST','/api/auth/otp/verify',JSON.stringify({phoneNumber:newPhone,code:sentCodes[1].code,projectId:'existing-project'}),jsonHeaders);
    assert.equal(unassigned.status,400);
    const newLogin=await request('POST','/api/auth/otp/verify',JSON.stringify({phoneNumber:newPhone,code:sentCodes[1].code}),jsonHeaders);
    assert.equal(newLogin.status,200);
    const newCookie=(Array.isArray(newLogin.headers['Set-Cookie'])?newLogin.headers['Set-Cookie'][0]:newLogin.headers['Set-Cookie']).split(';')[0];
    const newCustomer=resolveAuthenticatedCustomer({headers:{cookie:newCookie}});
    assert.ok(newCustomer.projectId);
    assert.notEqual(newCustomer.projectId,'existing-project');
    assert.equal(db.prepare('SELECT count(*) AS n FROM customer_accounts').get().n,2);

    delete process.env.AUTH_DEMO_MODE;
    delete process.env.AUTH_OTP_SECRET;
    delete process.env.KAVENEGAR_API_KEY;
    delete process.env.KAVENEGAR_OTP_TEMPLATE;
    const automaticCode=await request('POST','/api/auth/otp/request',JSON.stringify({phoneNumber:'09120000002'}),jsonHeaders);
    assert.equal(automaticCode.status,200);
    assert.equal(JSON.parse(automaticCode.body).demoOtpCode,'12345');
    const automaticLogin=await request('POST','/api/auth/otp/verify',JSON.stringify({phoneNumber:'09120000002',code:'12345'}),jsonHeaders);
    assert.equal(automaticLogin.status,200);
    assert.equal(JSON.parse(automaticLogin.body).isSimulated,true);

    const demo=await request('POST','/api/auth/demo-login',JSON.stringify({phoneNumber:'09120000002',code:'12345'}),jsonHeaders);
    assert.equal(demo.status,200);
    assert.equal(JSON.parse(demo.body).isSimulated,true);
    const demoCookie=(Array.isArray(demo.headers['Set-Cookie'])?demo.headers['Set-Cookie'][0]:demo.headers['Set-Cookie']).split(';')[0];
    assert.ok(resolveAuthenticatedCustomer({headers:{cookie:demoCookie}}).projectId);
    const invalidDemo=await request('POST','/api/auth/demo-login',JSON.stringify({phoneNumber:'09120000003',code:'99999'}),jsonHeaders);
    assert.equal(invalidDemo.status,401);
    assert.equal(sentCodes.length,2);
    console.log('customer-auth-fixtures-ok');
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    cwd: process.cwd(), encoding: "utf8", timeout: 20_000,
    env: { ...process.env, DB_PATH: ":memory:", SKIP_LISTEN: "1", VERIFY_TOKEN: "fixture", META_APP_SECRET: "meta-fixture",
      OPENAI_API_KEY: "openai-fixture", DATA_FINGERPRINT_SECRET: "fingerprint-fixture", ADMIN_TOKEN: "test-admin",
      PUBLIC_BASE_URL: "https://app.example.test", ZERNIO_DASHBOARD_ORIGIN: "https://app.example.test",
      AUTH_OTP_SECRET: "a".repeat(64), AUTH_DEMO_MODE: "false",
      KAVENEGAR_API_KEY: "kavenegar-server-key", KAVENEGAR_OTP_TEMPLATE: "sixft_verify" },
  });
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  assert.match(result.stdout, /customer-auth-fixtures-ok/);
});
