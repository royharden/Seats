import type {FastifyInstance} from "fastify";
import type {Pool} from "pg";
import {withTransaction} from "@seats/db";
import type {AuthContext} from "../../platform/session.ts";

/** Dedicated storage mutation; raw SDK HTTP routes remain denied. Cookie names
 * are never overwritten by a delayed response: server-side deletion revokes the
 * old credential; next sign-in/expiry replaces its unusable browser cookie. */
export function registerSignOutRoute(app:FastifyInstance,input:{pool:Pool;auth:AuthContext}) {
 const pool=input.pool,source=input.auth;
 if(typeof pool?.connect!=="function"||typeof source?.session!=="function"||typeof source.csrfAllows!=="function"||typeof source.currentSession!=="function")throw Error("Canonical sign-out dependencies required.");
 const readSession=source.session.bind(source),csrfAllows=source.csrfAllows.bind(source),currentSession=source.currentSession.bind(source);
 app.post("/v1/auth/sign-out",async(request,reply)=>{
  reply.header("cache-control","no-store, private");
  const body=request.body;
  if(!body||typeof body!=="object"||Array.isArray(body)||Object.keys(body).length)return reply.code(422).send({error:"invalid_request"});
  try {
   const session=await readSession(request);
   if(!csrfAllows(request,session))return reply.code(403).send({family:"forbidden"});
   await withTransaction(pool,async tx=>{
    // Revalidate the ORIGINAL credential and take the canonical mutex before
    // any session row effects, on this same READ COMMITTED transaction.
    const current=await currentSession(tx,request);
    if(!current)return;
    const rows=await tx.query<{id:string}>("DELETE FROM identity_session WHERE id=$1::uuid AND user_id=$2::uuid RETURNING id::text",[current.sessionId,current.userId]);
    if(rows.length!==1||rows[0]?.id!==current.sessionId)throw Error("Sign-out unavailable.");
   });
   // withTransaction returns ONLY after confirmed COMMIT. No cookie or success
   // escapes a lost COMMIT response, and the operation is never retried here.
   // Never expire a same-name browser cookie here. A delayed A response could
   // otherwise overwrite a new B credential before JavaScript sees the response.
   // The confirmed deleted session cannot authenticate; cookie cache is disabled.
   return reply.send({signedOut:true});
  }catch{
   reply.removeHeader("set-cookie");return reply.code(503).send({error:"unavailable"});
  }
 });
}
