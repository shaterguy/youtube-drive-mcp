import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mcpAuthFixture} from './mcp-auth-fixture.ts';

test('code and refresh issue 30-minute JWTs with 30-second replay and immediate revocation',async t=>{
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
  assert.deepEqual(rotated.rows,[{seconds:30}]);
  const revoke=await f.post('/oauth2/revoke',{client_id:f.clientId,token:next.refresh_token,token_type_hint:'refresh_token'});
  assert.equal(revoke.status,200);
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
  await assert.rejects(f.owner(latest.access_token),{code:'AUTH_REQUIRED'});
  assert.notEqual((await f.refresh(latest.refresh_token)).status,200);
 }finally{await f.close();}
});
