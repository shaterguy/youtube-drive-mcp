import {createAuthHandler} from '../src/auth-handler.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mcpAuthFixture} from './mcp-auth-fixture.ts';

test('code and refresh issue 30-minute JWTs with 120-second replay and immediate revocation',async t=>{
 t.mock.method(globalThis,'fetch',async()=>{throw new Error('UNEXPECTED_FIXTURE_NETWORK');});
 const f=await mcpAuthFixture();
 try{
  const code=await f.authorize(),next=await f.rotate(code.refresh_token);
  for(const pair of [code,next]){
   assert.ok('expires_in' in pair);assert.equal(pair.expires_in,1800);
   const {iat,exp}=await f.claims(pair.access_token);
   assert.ok(typeof iat==='number'&&typeof exp==='number');assert.equal(exp-iat,1800);
   assert.equal((await f.owner(pair.access_token)).id,f.userId);
  }
  const rotated=await f.query('SELECT EXTRACT(EPOCH FROM ("rotationReplayExpiresAt"-"rotatedAt"))::int AS seconds FROM "oauthRefreshToken" WHERE "rotatedAt" IS NOT NULL');
  assert.deepEqual(rotated.rows,[{seconds:120}]);
  const revoke=await f.post('/oauth2/revoke',{client_id:f.clientId,token:next.refresh_token,token_type_hint:'refresh_token'});
  assert.equal(revoke.status,200);
  assert.equal((await f.query("SELECT event FROM mcp_auth_events WHERE event='revoke_request'")).rows.length,1);
  for(const pair of [code,next])await assert.rejects(f.owner(pair.access_token),{code:'AUTH_REQUIRED'});
 }finally{await f.close();}
});

test('replaying a rotated parent after grace invalidates the entire family and its unexpired JWT',async t=>{
 t.mock.method(globalThis,'fetch',async()=>{throw new Error('UNEXPECTED_FIXTURE_NETWORK');});
 const f=await mcpAuthFixture();
 try{
  const child=await f.rotate();
  const expired=await f.query(`UPDATE "oauthRefreshToken" SET "rotationReplayExpiresAt"=now()-interval '1 second' WHERE "rotatedAt" IS NOT NULL`);
  assert.equal(expired.rowCount,1);
  const latest=await f.rotate(child.refresh_token);
  assert.equal((await f.owner(latest.access_token)).id,f.userId);
  const stale=await f.refresh(f.initialRefresh);
  assert.equal(stale.status,400);assert.equal((await stale.json()).error,'invalid_grant');
  assert.equal((await f.query('SELECT id FROM "oauthRefreshToken"')).rows.length,0);
  assert.deepEqual((await f.query('SELECT revoked_at IS NOT NULL AS revoked FROM mcp_grants')).rows,[{revoked:true}]);
  assert.equal((await f.query("SELECT event FROM mcp_auth_events WHERE event='token_request_deleted_family'")).rows.length,1);
  await assert.rejects(f.owner(latest.access_token),{code:'AUTH_REQUIRED'});
  assert.notEqual((await f.refresh(latest.refresh_token)).status,200);
 }finally{await f.close();}
});

test('a transient failure after issuance rolls back rotation and allows retry',async t=>{
 t.mock.method(globalThis,'fetch',async()=>{throw new Error('UNEXPECTED_FIXTURE_NETWORK');});
 const f=await mcpAuthFixture();
 try{
  const broken=createAuthHandler(f.pool,async request=>{
   assert.equal((await f.auth.handler(request)).status,200);
   return new Response(null,{status:503});
  });
  assert.equal((await f.refresh(f.initialRefresh,{},broken)).status,503);
  assert.deepEqual((await f.query('SELECT revoked,"rotatedAt" FROM "oauthRefreshToken"')).rows,[{revoked:null,rotatedAt:null}]);
  const pair=await f.rotate();
  assert.equal((await f.owner(pair.access_token)).id,f.userId);
  assert.deepEqual((await f.query('SELECT event FROM mcp_auth_events')).rows,[{event:'rotated'}]);
 }finally{await f.close();}
});

test('lost response retry, retired row cleanup, active deletion and reauthorization are distinct',async t=>{
 t.mock.method(globalThis,'fetch',async()=>{throw new Error('UNEXPECTED_FIXTURE_NETWORK');});
 const f=await mcpAuthFixture();
 try{
  const pair=await f.rotate();
  await f.query(`UPDATE "oauthRefreshToken" SET "rotatedAt"=now()-interval '65 seconds',"rotationReplayExpiresAt"=now()+interval '55 seconds' WHERE "rotatedAt" IS NOT NULL`);
  const retry=await f.rotate();
  assert.equal(retry.access_token,pair.access_token);assert.equal(retry.refresh_token,pair.refresh_token);
  assert.equal((await f.query('DELETE FROM "oauthRefreshToken" WHERE "rotatedAt" IS NOT NULL')).rowCount,1);
  assert.equal((await f.owner(pair.access_token)).id,f.userId);
  await f.rotate(pair.refresh_token);
  const fresh=await f.authorize();
  await assert.rejects(f.owner(pair.access_token),{code:'AUTH_REQUIRED'});
  await f.query('DELETE FROM "oauthRefreshToken"');
  await assert.rejects(f.owner(fresh.access_token),{code:'AUTH_REQUIRED'});
  assert.deepEqual((await f.query("SELECT event FROM mcp_auth_events WHERE event<>'rotated' ORDER BY occurred_at")).rows,[{event:'reauthorized'},{event:'live_refresh_deleted'}]);
 }finally{await f.close();}
});
