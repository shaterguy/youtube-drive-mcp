import {AsyncLocalStorage} from 'node:async_hooks';
import type {Pool,PoolClient} from 'pg';

type Scope={client:PoolClient; open:boolean};
const current=new AsyncLocalStorage<Scope>();

// The gate owns BEGIN, COMMIT and release. The adapter borrows its connection
// only during this request. Background work must not reuse a released client.
export async function withAuthTransaction<T>(client:PoolClient,work:()=>Promise<T>){
 const scope={client,open:true};
 try{return await current.run(scope,work);}finally{scope.open=false;}
}
export function authClient(){
 const scope=current.getStore();
 if(scope&&!scope.open)throw new Error('AUTH_TRANSACTION_ENDED');
 return scope?.client;
}

export function adapterPool(pool:Pool){
 return {
  async connect(){
   const client=authClient();
   if(!client)return pool.connect();
   return {
    query(sql:string,values?:unknown[]){
     if(authClient()!==client)throw new Error('AUTH_TRANSACTION_ENDED');
     // Never let a nested adapter transaction commit the enclosing grant.
     if(/^\s*(?:begin|start transaction|commit|rollback|end)\b/i.test(sql))
      throw new Error('UNEXPECTED_NESTED_AUTH_TRANSACTION');
     return client.query(sql,values);
    },
    release(){}
   };
  },
  async end(){}
 };
}
