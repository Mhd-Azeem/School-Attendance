const respond=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json;charset=UTF-8","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"content-type,authorization","access-control-allow-methods":"GET,POST,OPTIONS"}});
const usernameOf=n=>"TCH"+String(n).padStart(3,"0");
const validUsername=s=>/^TCH[0-9]{3,9}$/.test(s);
const secret=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),x=>x.toString(16).padStart(2,"0")).join("");
const newExpiry=()=>new Date(Date.now()+86400000).toISOString();
const expiredSql="datetime(expires_at)<=datetime('now')";
const error=(message,status=400)=>respond({error:message},status);
const changes=r=>Number(r?.meta?.changes||0);
async function body(req){try{return await req.json()}catch{return null}}
function audit(db,actor,action,target,details){return db.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) VALUES(?,?,'teacher_invitation',?,?)").bind(actor,action,target,JSON.stringify(details))}
export const isReservedTeacherUsername=s=>/^tch[0-9]+$/i.test(String(s||"").trim());

export async function activateTeacher(req,env,{sha256,hashPassword,id}){
 const b=await body(req);
 if(typeof b?.username!=="string"||typeof b?.code!=="string"||typeof b?.full_name!=="string"||typeof b?.password!=="string")return error("invalid_activation_request");
 const username=b.username.trim().toUpperCase(),code=b.code.trim().toLowerCase(),name=b.full_name.trim(),password=b.password;
 if(!validUsername(username)||!/^[a-f0-9]{32}$/.test(code)||name.length<2||name.length>100||password.length<10||password.length>128)return error("invalid_activation_request");
 const th=await sha256(code),db=env.DB;
 const found=await db.prepare("SELECT username FROM teacher_invitations WHERE username=? AND token_hash=? AND activated_at IS NULL AND revoked_at IS NULL AND NOT ("+expiredSql+")").bind(username,th).first();
 if(!found)return error("invitation_invalid_or_expired");
 const uid=id(),ph=await hashPassword(password);
 // The guarded claim and account creation execute in one D1 transaction. Concurrent claims cannot both succeed.
 const result=await db.batch([
  db.prepare("UPDATE teacher_invitations SET activated_at=CURRENT_TIMESTAMP,activated_user_id=? WHERE username=? AND token_hash=? AND activated_at IS NULL AND revoked_at IS NULL AND NOT ("+expiredSql+")").bind(uid,username,th),
  db.prepare("INSERT INTO users(id,full_name,email,username,password_hash,role,is_active) SELECT ?,?,?,username,?,'TEACHER',1 FROM teacher_invitations WHERE username=? AND activated_user_id=?").bind(uid,name,uid+"@local.invalid",ph,username,uid),
  db.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) SELECT ?,'TEACHER_INVITATION_ACTIVATED','teacher_invitation',username,? FROM teacher_invitations WHERE username=? AND activated_user_id=?").bind(uid,JSON.stringify({username}),username,uid)
 ]);
 if(changes(result[1])!==1)return error("invitation_invalid_or_expired");
 return respond({ok:true,username},201);
}

export async function manageTeacherInvitations(req,env,u,{sha256}){
 if(u.role!=="SECTION_HEAD")return error("forbidden",403);
 const db=env.DB,p=new URL(req.url).pathname.replace(/\/$/,"");
 if(p==="/api/teacher-invitations/directory"&&req.method==="GET"){
  const params=new URL(req.url).searchParams,q=String(params.get("q")||"").trim().slice(0,100).toLowerCase(),status=params.get("status")||"ALL",offset=Number(params.get("offset")||0);
  if(!Number.isSafeInteger(offset)||offset<0||offset>1000000||!["ALL","ACTIVE","DISABLED","PENDING","EXPIRED","REVOKED","DELETED"].includes(status))return error("invalid_directory_filter");
  // The users table is authoritative for current names, status and assignments.
  // Keep unclaimed invitations and retired IDs visible without exposing activation codes.
  const rows=await db.prepare(`WITH directory AS (
   SELECT u.id record_id,u.username,u.full_name,CASE WHEN u.is_active=1 THEN 'ACTIVE' ELSE 'DISABLED' END status,
    (SELECT group_concat(c.display_name,', ') FROM teacher_class_assignments a JOIN classes c ON c.id=a.class_id WHERE a.teacher_id=u.id AND a.is_active=1 AND c.is_active=1) classes,
    (SELECT c.display_name FROM class_teacher_assignments a JOIN classes c ON c.id=a.class_id WHERE a.teacher_id=u.id AND c.is_active=1 LIMIT 1) class_teacher
   FROM users u WHERE u.role='TEACHER'
   UNION ALL
   SELECT i.username,i.username,NULL,CASE WHEN i.activated_at IS NOT NULL THEN 'DELETED' WHEN i.revoked_at IS NOT NULL THEN 'REVOKED' WHEN datetime(i.expires_at)<=datetime('now') THEN 'EXPIRED' ELSE 'PENDING' END,NULL,NULL
   FROM teacher_invitations i WHERE NOT EXISTS(SELECT 1 FROM users u WHERE u.id=i.activated_user_id AND u.role='TEACHER')
  ) SELECT * FROM directory
  WHERE (?='ALL' OR status=?) AND (?='' OR instr(lower(coalesce(username,'')),?)>0 OR instr(lower(coalesce(full_name,'')),?)>0)
  ORDER BY CASE WHEN upper(substr(username,1,3))='TCH' AND length(username)>3 AND substr(username,4) NOT GLOB '*[^0-9]*' THEN 0 ELSE 1 END,
   CASE WHEN upper(substr(username,1,3))='TCH' AND substr(username,4) NOT GLOB '*[^0-9]*' THEN CAST(substr(username,4) AS INTEGER) END,
   username COLLATE NOCASE,record_id LIMIT 101 OFFSET ?`).bind(status,status,q,q,q,offset).all();
  return respond({teachers:rows.results.slice(0,100),has_more:rows.results.length>100});
 }
 if(p==="/api/teacher-invitations"&&req.method==="GET"){
  const rows=await db.prepare("SELECT i.username,i.sequence_number,i.created_at,i.expires_at,u.full_name,CASE WHEN i.activated_at IS NOT NULL THEN 'ACTIVATED' WHEN i.revoked_at IS NOT NULL THEN 'REVOKED' WHEN "+expiredSql+" THEN 'EXPIRED' ELSE 'PENDING' END status FROM teacher_invitations i LEFT JOIN users u ON u.id=i.activated_user_id ORDER BY i.sequence_number DESC LIMIT 500").all();
  return respond({invitations:rows.results});
 }
 if(p==="/api/teacher-invitations"&&req.method==="POST"){
  const b=await body(req),count=b?.count;
  if(!Number.isInteger(count)||count<1||count>100)return error("count_must_be_1_to_100");
  // Atomic allocation. Gaps after failed writes are intentional: never recycle IDs.
  const row=await db.prepare("UPDATE teacher_id_sequence SET last_number=last_number+? WHERE singleton=1 AND last_number+?<=999999999 RETURNING last_number").bind(count,count).first();
  if(!row)return error("teacher_id_sequence_exhausted",409);
  const last=Number(row.last_number),expires_at=newExpiry(),invitations=[],stmts=[];
  for(let n=last-count+1;n<=last;n++){
   const username=usernameOf(n),code=secret();
   invitations.push({username,code,expires_at,sequence_number:n});
  }
  // Chunk inserts below D1's per-statement bound parameter limit.
  for(let offset=0;offset<invitations.length;offset+=15){
   const chunk=invitations.slice(offset,offset+15),values=[];
   for(const i of chunk)values.push(i.username,i.sequence_number,await sha256(i.code),i.expires_at,u.id);
   stmts.push(db.prepare("INSERT INTO teacher_invitations(username,sequence_number,token_hash,expires_at,created_by) VALUES "+chunk.map(()=>"(?,?,?,?,?)").join(",")).bind(...values));
  }
  stmts.push(audit(db,u.id,"TEACHER_INVITATIONS_CREATED",invitations[0].username,{count,first:invitations[0].username,last:invitations.at(-1).username}));
  await db.batch(stmts);
  return respond({invitations:invitations.map(({username,code,expires_at})=>({username,code,expires_at}))},201);
 }
 const match=p.match(/^\/api\/teacher-invitations\/(TCH[0-9]{3,9})\/(regenerate|revoke)$/i);
 if(match&&req.method==="POST"){
  const username=match[1].toUpperCase(),regenerate=match[2]==="regenerate";
  const code=regenerate?secret():null,expires_at=regenerate?newExpiry():null;
  // Keep the audit and mutation atomic; conditional audit uses the previous statement's changes().
  const mutation=regenerate
   ?db.prepare("UPDATE teacher_invitations SET token_hash=?,expires_at=? WHERE username=? AND activated_at IS NULL AND revoked_at IS NULL").bind(await sha256(code),expires_at,username)
   :db.prepare("UPDATE teacher_invitations SET revoked_at=CURRENT_TIMESTAMP WHERE username=? AND activated_at IS NULL AND revoked_at IS NULL").bind(username);
  const results=await db.batch([mutation,db.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) SELECT ?,?,'teacher_invitation',?,? WHERE changes()=1").bind(u.id,regenerate?"TEACHER_INVITATION_REGENERATED":"TEACHER_INVITATION_REVOKED",username,JSON.stringify({username}))]);
  if(changes(results[0])!==1)return error("invitation_unavailable",409);
  return respond(regenerate?{username,code,expires_at}:{ok:true});
 }
 return error("not_found",404);
}
