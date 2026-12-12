import {test} from 'node:test';
import assert from 'node:assert/strict';
import {observeOAuth} from '../src/auth-handler.ts';

test('OAuth diagnostics preserve the response and only record fixed operation, status and error labels',async t=>{
 const seen:unknown[][]=[];
 for(const level of ['info','warn'] as const)t.mock.method(console,level,(...fields:unknown[])=>seen.push(fields));
 const send=(path:string,response:Response)=>observeOAuth(async()=>response)(
  new Request('https://example.org/api/auth/'+path+'?code=private-query',{method:'POST',body:'private-body'}));
 const success=Response.json({access_token:'private-access',refresh_token:'private-refresh'});
 assert.equal(await send('oauth2/token',success),success);
 assert.equal(success.bodyUsed,false);
 await send('oauth2/revoke',new Response(null,{status:200}));
 const rejected={error:'invalid_grant',error_description:'private-description'};
 const response=await send('oauth2/token',Response.json(rejected,{status:400}));
 assert.deepEqual(await response.json(),rejected);
 await send('oauth2/token',Response.json({error:'private-error'},{status:400}));
 await send('oauth2/token',new Response('private-error-page',{status:502}));
 await send('oauth2/introspect',Response.json({active:false}));
 const failure=new Error('private-failure');
 const broken=observeOAuth(async()=>{throw failure;});
 await assert.rejects(broken(new Request('https://example.org/api/auth/oauth2/token',{method:'POST'})),error=>error===failure);
 assert.deepEqual(seen,[
  ['mcp_oauth','token',200],['mcp_oauth','revoke',200],
  ['mcp_oauth','token',400,'invalid_grant'],['mcp_oauth','token',400,'other'],
  ['mcp_oauth','token',502,'unreadable'],['mcp_oauth','token',503,'exception'],
 ]);
});
