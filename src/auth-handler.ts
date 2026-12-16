import {withAuthTransaction} from './auth-transaction.ts';
import type {Pool} from 'pg';
import {AppError} from './config.ts';

const WAIT_MS=5000,MAX_QUEUED=31;
type Waiter={resolve:()=>void;timer:ReturnType<typeof setTimeout>};
const oauthErrors=new Set(['invalid_grant','invalid_client','invalid_scope','invalid_request','invalid_target','temporarily_unavailable','server_error']);

/** Never log credentials, URLs, query parameters, response text or exception details. */
export function observeOAuth(handle:(request:Request)=>Promise<Response>){
 return async(request:Request):Promise<Response>=>{
  const path=new URL(request.url).pathname;
  const operation=path==='/api/auth/oauth2/token'?'token':path==='/api/auth/oauth2/revoke'?'revoke':null;
  if(!operation||request.method!=='POST')return handle(request);
  let response:Response;
  try{response=await handle(request);}
  catch(error){
   const status=error instanceof AppError?error.status:503;
   console.warn('mcp_oauth',operation,status,'exception');
   throw error;
  }
  if(response.ok)console.info('mcp_oauth',operation,response.status);
  else{
   let reason='other';
   try{
    const body=await response.clone().json();
    if(typeof body?.error==='string'&&oauthErrors.has(body.error))reason=body.error;
   }catch{reason='unreadable';}
   console.warn('mcp_oauth',operation,response.status,reason);
  }
  return response;
 };
}

/** Single-owner service: order token issuance and revocation across instances.
 * The maintained provider still owns client authentication and encrypted replay.
 */
export function createAuthHandler(pool:Pick<Pool,'connect'>,handle:(request:Request)=>Promise<Response>){
 let active=false;const queue:Waiter[]=[];
 const enter=async()=>{
  if(!active){active=true;return;}
  if(queue.length>=MAX_QUEUED)throw new AppError('AUTH_TEMPORARILY_UNAVAILABLE',503);
  await new Promise<void>((resolve,reject)=>{
   const waiter:Waiter={resolve,timer:setTimeout(()=>{const index=queue.indexOf(waiter);if(index>=0)queue.splice(index,1);reject(new AppError('AUTH_TEMPORARILY_UNAVAILABLE',503));},WAIT_MS)};
   queue.push(waiter);
  });
 };
 const leave=()=>{const next=queue.shift();if(next){clearTimeout(next.timer);next.resolve();}else active=false;};
 return async(request:Request):Promise<Response>=>{
  if(request.method!=='POST'||!['/api/auth/oauth2/token','/api/auth/oauth2/revoke'].includes(new URL(request.url).pathname))return handle(request);
  const deadline=performance.now()+WAIT_MS;await enter();
  try{
   if(performance.now()>=deadline)throw new AppError('AUTH_TEMPORARILY_UNAVAILABLE',503);
   const client=await pool.connect();let failed=false;const lost=()=>{failed=true;};client.on('error',lost);
   try{
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout='45s'");
    // Fixed service namespace; no raw token, client secret or request body enters SQL.
    await client.query('SELECT pg_advisory_xact_lock(89177232)');
    if(failed||performance.now()>=deadline)throw new AppError('AUTH_TEMPORARILY_UNAVAILABLE',503);
    if(new URL(request.url).pathname.endsWith('/revoke'))await client.query("SET LOCAL ydmcp.operation='revoke'");
    else await client.query("SET LOCAL ydmcp.operation='token'");
    const response=await withAuthTransaction(client,()=>handle(request));
    // Preserve intentional invalid_grant revocations on 4xx. Never persist
    // a half-rotation after a transient failure.
    if(response.status>=500){await client.query('ROLLBACK');return response;}
    if(failed)throw new AppError('AUTH_TEMPORARILY_UNAVAILABLE',503);
    const result=await client.query('COMMIT');
    if(result.command==='ROLLBACK')throw new AppError('AUTH_TEMPORARILY_UNAVAILABLE',503);
    return response;
   }catch(error){try{await client.query('ROLLBACK');}catch{failed=true;}throw error;
   }finally{client.removeListener('error',lost);client.release(failed);}
  }finally{leave();}
 };
}
