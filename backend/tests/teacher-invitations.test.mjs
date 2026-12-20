import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {activateTeacher,manageTeacherInvitations,isReservedTeacherUsername} from '../src/teacher-invitations.mjs';
const sha256=async s=>createHash('sha256').update(s).digest('hex');
const deps={sha256,hashPassword:async p=>'test-hash-'+p,id:randomUUID};
function setup(){
 const sql=new DatabaseSync(':memory:');sql.exec('PRAGMA foreign_keys=ON');
 for(const file of ['0001_initial.sql','0002_username_login.sql','0004_period_teacher_attendance.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 sql.prepare("INSERT INTO users(id,full_name,email,username,password_hash,role) VALUES('head','Head','head@local.invalid','head','x','SECTION_HEAD'),('existing','Existing','existing@local.invalid','tch009','x','TEACHER')").run();
 sql.exec(readFileSync(new URL('../migrations/0009_teacher_invitations.sql',import.meta.url),'utf8'));
 const db={prepare(query){return {bind(...args){return make(query,args)},...make(query,[])}},async batch(stmts){sql.exec('BEGIN');try{const out=[];for(const s of stmts)out.push(await s.run());sql.exec('COMMIT');return out}catch(e){sql.exec('ROLLBACK');throw e}}};
 function make(query,args){return {async first(){return sql.prepare(query).get(...args)||null},async all(){return {results:sql.prepare(query).all(...args)}},async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}}}}}
 const env={DB:db},head={id:'head',role:'SECTION_HEAD'};
 const req=(path,method='GET',data)=>new Request('https://test.invalid'+path,{method,...(data===undefined?{}:{headers:{'content-type':'application/json'},body:JSON.stringify(data)})});
 const manage=(path,method,data,user=head)=>manageTeacherInvitations(req(path,method,data),env,user,deps);
 const activate=(slip,overrides={})=>activateTeacher(req('/api/auth/activate-teacher','POST',{username:slip.username,code:slip.code,full_name:'Test Teacher',password:'long-password-1',...overrides}),env,deps);
 return {sql,manage,activate};
}
test('bulk generates sequential unique IDs above existing names; secrets are hashed and not listed',async()=>{
 const {sql,manage}=setup();
 assert.equal(isReservedTeacherUsername('tch010'),true);
 const response=await manage('/api/teacher-invitations','POST',{count:100});
 assert.equal(response.status,201);
 const {invitations}=await response.json();assert.equal(invitations.length,100);assert.equal(invitations[0].username,'TCH010');assert.equal(invitations.at(-1).username,'TCH109');
 assert.equal(new Set(invitations.map(x=>x.code)).size,100);
 assert.equal(sql.prepare('SELECT token_hash FROM teacher_invitations WHERE username=?').get(invitations[0].username).token_hash,await sha256(invitations[0].code));
 const list=await (await manage('/api/teacher-invitations','GET')).json();assert.equal(list.invitations.length,100);assert.ok(!('code' in list.invitations[0]));assert.ok(!('token_hash' in list.invitations[0]));
 const next=await (await manage('/api/teacher-invitations','POST',{count:1})).json();assert.equal(next.invitations[0].username,'TCH110');
});
test('teacher cannot generate, list or revoke; rejects invalid count',async()=>{
 const {manage}=setup();
 for(const [path,method,data] of [['/api/teacher-invitations','GET',undefined],['/api/teacher-invitations','POST',{count:1}],['/api/teacher-invitations/TCH010/revoke','POST',undefined]]){
  assert.equal((await manage(path,method,data,{id:'existing',role:'TEACHER'})).status,403);
 }
 for(const count of [0,101,1.5,'10'])assert.equal((await manage('/api/teacher-invitations','POST',{count})).status,400);
});
test('activation is single-use, validates password, creates only an unassigned teacher',async()=>{
 const {sql,manage,activate}=setup();const {invitations:[slip]}=await (await manage('/api/teacher-invitations','POST',{count:1})).json();
 assert.equal((await activate(slip,{password:'short'})).status,400);
 assert.equal((await activate(slip,{code:'0'.repeat(32)})).status,400);
 const result=await activate(slip);assert.equal(result.status,201);
 assert.equal((await activate(slip)).status,400);
 const u=sql.prepare('SELECT id,role,is_active FROM users WHERE username=?').get(slip.username);assert.equal(u.role,'TEACHER');assert.equal(u.is_active,1);
 assert.equal(sql.prepare('SELECT count(*) n FROM teacher_class_assignments WHERE teacher_id=?').get(u.id).n,0);
 assert.equal((await manage('/api/teacher-invitations/'+slip.username+'/regenerate','POST')).status,409);
});
test('expired and revoked codes cannot activate; regeneration invalidates the old code',async()=>{
 const {sql,manage,activate}=setup();const {invitations:[a,b]}=await (await manage('/api/teacher-invitations','POST',{count:2})).json();
 sql.prepare("UPDATE teacher_invitations SET expires_at='2000-01-01T00:00:00Z' WHERE username=?").run(a.username);
 assert.equal((await activate(a)).status,400);
 const result=await manage('/api/teacher-invitations/'+a.username+'/regenerate','POST');assert.equal(result.status,200);
 const renewed=await result.json();assert.equal((await activate(a)).status,400);assert.equal((await activate(renewed)).status,201);
 assert.equal((await manage('/api/teacher-invitations/'+b.username+'/revoke','POST')).status,200);assert.equal((await activate(b)).status,400);assert.equal((await manage('/api/teacher-invitations/'+b.username+'/regenerate','POST')).status,409);
});
test('failed account insert rolls back invitation claim',async()=>{
 const {sql,manage,activate}=setup();const {invitations:[slip]}=await (await manage('/api/teacher-invitations','POST',{count:1})).json();
 sql.prepare("INSERT INTO users(id,full_name,email,username,password_hash,role) VALUES('collision','Collision','collision@local.invalid',?,'x','TEACHER')").run(slip.username);
 await assert.rejects(()=>activate(slip));
 assert.equal(sql.prepare('SELECT activated_at FROM teacher_invitations WHERE username=?').get(slip.username).activated_at,null);
});

test('directory lists registered teachers and invitations, filters names and status, never returns secrets',async()=>{
 const {sql,manage,activate}=setup();
 const {invitations:[a,b]}=await (await manage('/api/teacher-invitations','POST',{count:2})).json();
 assert.equal((await activate(a,{full_name:'Ahmed'})).status,201);
 const dir=async suffix=>(await (await manage('/api/teacher-invitations/directory'+suffix,'GET')).json()).teachers;
 const list=await dir('');
 assert.equal(list.length,3);
 assert.deepEqual(list.map(x=>x.username.toUpperCase()),['TCH009','TCH010','TCH011']);
 assert.equal(list.find(x=>x.username===a.username).full_name,'Ahmed');
 assert.equal(list.find(x=>x.username===b.username).status,'PENDING');
 assert.ok(list.every(x=>!('token_hash' in x)&&!('code' in x)&&!('password_hash' in x)));
 assert.equal((await dir('?q=ahmed')).length,1);
 assert.equal((await dir('?status=PENDING')).length,1);
 sql.prepare("UPDATE users SET is_active=0,full_name='Ahmed Updated' WHERE username=?").run(a.username);
 const disabled=await dir('?status=DISABLED');assert.equal(disabled[0].full_name,'Ahmed Updated');
 assert.equal((await manage('/api/teacher-invitations/directory','GET',undefined,{id:'existing',role:'TEACHER'})).status,403);
});
