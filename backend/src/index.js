import {activateTeacher,manageTeacherInvitations,isReservedTeacherUsername} from "./teacher-invitations.mjs";
const JSON_HEADERS={"content-type":"application/json;charset=UTF-8"};
const cors={"access-control-allow-origin":"*","access-control-allow-headers":"content-type,authorization","access-control-allow-methods":"GET,POST,PUT,DELETE,OPTIONS"};
const out=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{...JSON_HEADERS,...cors}});
const id=()=>crypto.randomUUID();
const hex=b=>[...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join("");
async function sha256(s){return hex(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s)))}
async function hashPassword(password,salt=id()){const data=new TextEncoder().encode(password);const key=await crypto.subtle.importKey("raw",data,"PBKDF2",false,["deriveBits"]);const bits=await crypto.subtle.deriveBits({name:"PBKDF2",salt:new TextEncoder().encode(salt),iterations:100000,hash:"SHA-256"},key,256);return "pbkdf2$100000$"+salt+"$"+hex(bits)}
async function verifyPassword(password,stored){const [kind,it,salt,want]=stored.split("$");if(kind!=="pbkdf2")return false;const data=new TextEncoder().encode(password);const key=await crypto.subtle.importKey("raw",data,"PBKDF2",false,["deriveBits"]);const bits=await crypto.subtle.deriveBits({name:"PBKDF2",salt:new TextEncoder().encode(salt),iterations:Number(it),hash:"SHA-256"},key,256);return hex(bits)===want}
async function userFromRequest(req,env){const h=req.headers.get("authorization")||"";if(!h.startsWith("Bearer "))return null;const token=h.slice(7);const th=await sha256(token);return env.DB.prepare(`SELECT u.id,u.full_name,u.username,u.role,u.is_active FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>datetime('now') AND u.is_active=1`).bind(th).first()}
async function canClass(env,u,classId){if(u.role==="SECTION_HEAD")return true;return !!await env.DB.prepare("SELECT 1 ok FROM teacher_class_assignments WHERE teacher_id=? AND class_id=? AND is_active=1").bind(u.id,classId).first()}
async function isPrimarySectionHead(env,u){if(u.role!=="SECTION_HEAD")return false;const primary=await env.DB.prepare("SELECT id FROM users WHERE role='SECTION_HEAD' ORDER BY created_at ASC LIMIT 1").first();return !!primary&&primary.id===u.id}
async function ensureProfilePhotos(env){await env.DB.prepare("CREATE TABLE IF NOT EXISTS user_profile_photos (user_id TEXT PRIMARY KEY, data_url TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE)").run()}
async function ensureStudentNotes(env){await env.DB.prepare("CREATE TABLE IF NOT EXISTS student_notes (id TEXT PRIMARY KEY, student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE, created_by TEXT NOT NULL REFERENCES users(id), note TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)").run();await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_student_notes_student_created ON student_notes(student_id,created_at)").run()}
async function ensureAcademicPromotion(env){
 await env.DB.prepare("CREATE TABLE IF NOT EXISTS academic_promotions (id TEXT PRIMARY KEY, from_year_id TEXT NOT NULL REFERENCES academic_years(id), to_year_id TEXT NOT NULL REFERENCES academic_years(id), status TEXT NOT NULL DEFAULT 'COMPLETED' CHECK(status IN ('DRAFT','COMPLETED')), created_by TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, confirmed_at TEXT, UNIQUE(from_year_id,to_year_id))").run();
 await env.DB.prepare("CREATE TABLE IF NOT EXISTS promotion_class_mappings (id TEXT PRIMARY KEY, promotion_id TEXT NOT NULL REFERENCES academic_promotions(id) ON DELETE CASCADE, from_class_id TEXT NOT NULL REFERENCES classes(id), to_class_id TEXT REFERENCES classes(id), new_teacher_id TEXT REFERENCES users(id), UNIQUE(promotion_id,from_class_id))").run();
 await env.DB.prepare("CREATE TABLE IF NOT EXISTS promotion_students (id TEXT PRIMARY KEY, promotion_id TEXT NOT NULL REFERENCES academic_promotions(id) ON DELETE CASCADE, student_id TEXT NOT NULL REFERENCES students(id), from_class_id TEXT NOT NULL REFERENCES classes(id), to_class_id TEXT REFERENCES classes(id), outcome TEXT NOT NULL CHECK(outcome IN ('PROMOTE','REPEAT','LEFT')), UNIQUE(promotion_id,student_id))").run();
 await env.DB.prepare("CREATE TABLE IF NOT EXISTS class_teacher_history (id TEXT PRIMARY KEY, academic_year_id TEXT NOT NULL REFERENCES academic_years(id), class_id TEXT NOT NULL REFERENCES classes(id), teacher_id TEXT NOT NULL REFERENCES users(id), assigned_by TEXT REFERENCES users(id), assigned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)").run();
}
async function json(req){try{return await req.json()}catch{return null}}

export default {async fetch(req,env){
  if(req.method==="OPTIONS")return new Response(null,{status:204,headers:cors});
  const url=new URL(req.url), p=url.pathname.replace(/\/$/,"")||"/";
  try{
    if(p==="/api/health"){
      // Read-only schema readiness check; never disclose account or invitation data.
      let teacher_invitations_ready=false;
      try{
        const seq=await env.DB.prepare("SELECT 1 AS ready FROM teacher_id_sequence WHERE singleton=1").first();
        await env.DB.prepare("SELECT username,token_hash,expires_at,activated_user_id,revoked_at FROM teacher_invitations LIMIT 0").all();
        await env.DB.prepare("SELECT teacher_id,class_id FROM class_teacher_assignments LIMIT 0").all();
        teacher_invitations_ready=!!seq;
      }catch{}
      return new Response(JSON.stringify({ok:true,service:"school-attendance-api",database:"D1",teacher_invitations_ready}),{headers:{...JSON_HEADERS,...cors,"cache-control":"no-store"}});
    }
    if(p==="/api/setup/status"&&req.method==="GET"){
      const row=await env.DB.prepare("SELECT COUNT(*) count FROM users WHERE role='SECTION_HEAD'").first();
      return out({needs_section_head:Number(row?.count||0)===0});
    }
    if(p==="/api/setup/section-head"&&req.method==="POST"){
      const exists=await env.DB.prepare("SELECT 1 FROM users WHERE role='SECTION_HEAD' LIMIT 1").first();
      if(exists)return out({error:"initial_setup_complete"},409);
      const b=await json(req); if(!b?.full_name||!b?.username||!b?.password||b.password.length<10)return out({error:"full_name_username_and_password_min_10_required"},400);
      if(isReservedTeacherUsername(b.username))return out({error:"teacher_id_reserved"},409);
       const uid=id(), ph=await hashPassword(b.password);
      await env.DB.prepare("INSERT INTO users(id,full_name,email,username,password_hash,role) VALUES(?,?,?,?,?, 'SECTION_HEAD')").bind(uid,b.full_name.trim(),b.username.trim().toLowerCase()+'@local.invalid',b.username.trim().toLowerCase(),ph).run();
      return out({ok:true,user_id:uid},201);
    }
    if(p==="/api/auth/login"&&req.method==="POST"){
      const b=await json(req); const u=await env.DB.prepare("SELECT * FROM users WHERE username=? COLLATE NOCASE AND is_active=1").bind(b?.username||"").first();
      if(!u||!await verifyPassword(b?.password||"",u.password_hash))return out({error:"invalid_credentials"},401);
      const token=hex(crypto.getRandomValues(new Uint8Array(32))), th=await sha256(token), sid=id();
      await env.DB.prepare("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES(?,?,?,datetime('now','+30 days'))").bind(sid,u.id,th).run();
      return out({token,user:{id:u.id,full_name:u.full_name,username:u.username,role:u.role}});
    }
    if(p==="/api/auth/activate-teacher"&&req.method==="POST")return await activateTeacher(req,env,{sha256,hashPassword,id});
    const u=await userFromRequest(req,env); if(!u)return out({error:"unauthorized"},401);
    if(p==="/api/teacher-invitations"||p.startsWith("/api/teacher-invitations/"))return await manageTeacherInvitations(req,env,u,{sha256});
    if(p==="/api/auth/me"&&req.method==="GET")return out({user:u});
    if(p==="/api/academic-year"&&req.method==="GET"){
      await ensureAcademicPromotion(env);
      const current=await env.DB.prepare("SELECT id,name,starts_on,ends_on,is_current FROM academic_years WHERE is_current=1 ORDER BY name DESC LIMIT 1").first();
      const years=(await env.DB.prepare("SELECT id,name,starts_on,ends_on,is_current FROM academic_years ORDER BY name DESC").all()).results;
      const promotions=(await env.DB.prepare("SELECT p.id,p.status,p.created_at,p.confirmed_at,fy.name from_year,ty.name to_year FROM academic_promotions p JOIN academic_years fy ON fy.id=p.from_year_id JOIN academic_years ty ON ty.id=p.to_year_id ORDER BY p.created_at DESC").all()).results;
      return out({current,years,promotions});
    }
    if(u.role==="SECTION_HEAD"&&p==="/api/promotion/plan"&&req.method==="GET"){
      await ensureAcademicPromotion(env);
      const current=await env.DB.prepare("SELECT id,name,starts_on,ends_on FROM academic_years WHERE is_current=1 ORDER BY name DESC LIMIT 1").first();
      if(!current)return out({error:"current_academic_year_missing"},409);
      const classes=(await env.DB.prepare("SELECT c.id,c.grade_id,c.name,c.display_name,g.name grade_name,(SELECT COUNT(*) FROM students s WHERE s.class_id=c.id AND s.is_active=1) student_count FROM classes c JOIN grades g ON g.id=c.grade_id WHERE c.is_active=1 AND g.is_active=1 ORDER BY g.sort_order,c.display_name").all()).results;
      for(const cls of classes){
        const ct=await env.DB.prepare("SELECT u.id,u.full_name FROM class_teacher_assignments a JOIN users u ON u.id=a.teacher_id WHERE a.class_id=? AND u.is_active=1 LIMIT 1").bind(cls.id).first();
        cls.class_teacher=ct||null;
        cls.students=(await env.DB.prepare("SELECT id,admission_number,full_name,class_id FROM students WHERE class_id=? AND is_active=1 ORDER BY admission_number COLLATE NOCASE,full_name").bind(cls.id).all()).results;
      }
      const teachers=(await env.DB.prepare("SELECT id,full_name,username FROM users WHERE role='TEACHER' AND is_active=1 ORDER BY full_name").all()).results;
      const years=(await env.DB.prepare("SELECT id,name,is_current FROM academic_years ORDER BY name DESC").all()).results;
      const n=Number(current.name),suggested_year=Number.isFinite(n)?String(n+1):String(new Date().getFullYear()+1);
      return out({current,suggested_year,classes,teachers,years});
    }
    if(u.role==="SECTION_HEAD"&&p==="/api/promotion/execute"&&req.method==="POST"){
      await ensureAcademicPromotion(env);
      const b=await json(req),targetYear=String(b?.target_year||"").trim(),mappings=Array.isArray(b?.mappings)?b.mappings:[];
      if(!/^\d{4}$/.test(targetYear)||!mappings.length)return out({error:"invalid_promotion_request"},400);
      const current=await env.DB.prepare("SELECT id,name FROM academic_years WHERE is_current=1 ORDER BY name DESC LIMIT 1").first();
      if(!current)return out({error:"current_academic_year_missing"},409);
      if(String(current.name)===targetYear)return out({error:"target_year_must_be_new"},409);
      const existing=await env.DB.prepare("SELECT p.id FROM academic_promotions p JOIN academic_years y ON y.id=p.to_year_id WHERE p.from_year_id=? AND y.name=? LIMIT 1").bind(current.id,targetYear).first();
      if(existing)return out({error:"promotion_already_completed"},409);

      let target=await env.DB.prepare("SELECT id,name FROM academic_years WHERE name=? LIMIT 1").bind(targetYear).first();
      const targetId=target?.id||("ay-"+targetYear);
      const promotionId=id(),stmts=[];
      if(!target)stmts.push(env.DB.prepare("INSERT INTO academic_years(id,name,starts_on,ends_on,is_current) VALUES(?,?,?,?,0)").bind(targetId,targetYear,targetYear+"-01-01",targetYear+"-12-31"));
      stmts.push(env.DB.prepare("INSERT INTO academic_promotions(id,from_year_id,to_year_id,status,created_by,confirmed_at) VALUES(?,?,?,'COMPLETED',?,CURRENT_TIMESTAMP)").bind(promotionId,current.id,targetId,u.id));

      const seenStudents=new Set(),seenTeachers=new Set();
      let promoted=0,repeated=0,left=0;
      for(const map of mappings){
        const fromClass=String(map?.from_class_id||""),toClass=map?.to_class_id?String(map.to_class_id):null,teacherId=map?.teacher_id?String(map.teacher_id):null,students=Array.isArray(map?.students)?map.students:[];
        if(!fromClass)return out({error:"invalid_class_mapping"},400);
        const fromExists=await env.DB.prepare("SELECT id FROM classes WHERE id=? AND is_active=1").bind(fromClass).first();
        if(!fromExists)return out({error:"source_class_not_found"},404);
        if(toClass&&!await env.DB.prepare("SELECT id FROM classes WHERE id=? AND is_active=1").bind(toClass).first())return out({error:"destination_class_not_found"},404);
        if(teacherId&&!await env.DB.prepare("SELECT id FROM users WHERE id=? AND role='TEACHER' AND is_active=1").bind(teacherId).first())return out({error:"teacher_not_found"},404);
        if(teacherId&&seenTeachers.has(teacherId))return out({error:"teacher_assigned_to_multiple_classes"},409);
        if(teacherId)seenTeachers.add(teacherId);

        stmts.push(env.DB.prepare("INSERT INTO promotion_class_mappings(id,promotion_id,from_class_id,to_class_id,new_teacher_id) VALUES(?,?,?,?,?)").bind(id(),promotionId,fromClass,toClass,teacherId));
        if(teacherId&&toClass){
          stmts.push(env.DB.prepare("DELETE FROM class_teacher_assignments WHERE class_id=? OR teacher_id=?").bind(toClass,teacherId));
          stmts.push(env.DB.prepare("INSERT INTO class_teacher_assignments(class_id,teacher_id,assigned_by) VALUES(?,?,?)").bind(toClass,teacherId,u.id));
          stmts.push(env.DB.prepare("INSERT INTO teacher_class_assignments(teacher_id,class_id,assigned_by,is_active) VALUES(?,?,?,1) ON CONFLICT(teacher_id,class_id) DO UPDATE SET is_active=1,assigned_by=excluded.assigned_by").bind(teacherId,toClass,u.id));
          stmts.push(env.DB.prepare("INSERT INTO class_teacher_history(id,academic_year_id,class_id,teacher_id,assigned_by) VALUES(?,?,?,?,?)").bind(id(),targetId,toClass,teacherId,u.id));
        }

        for(const decision of students){
          const studentId=String(decision?.student_id||""),outcome=String(decision?.outcome||"");
          if(!studentId||!["PROMOTE","REPEAT","LEFT"].includes(outcome)||seenStudents.has(studentId))return out({error:"invalid_student_decision"},400);
          const st=await env.DB.prepare("SELECT id,class_id FROM students WHERE id=? AND is_active=1").bind(studentId).first();
          if(!st||st.class_id!==fromClass)return out({error:"student_class_mismatch"},409);
          seenStudents.add(studentId);
          if(outcome==="PROMOTE"){
            if(!toClass)return out({error:"destination_required_for_promotion"},400);
            stmts.push(env.DB.prepare("UPDATE students SET class_id=?,is_active=1,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(toClass,studentId));
            stmts.push(env.DB.prepare("INSERT INTO student_class_history(id,student_id,from_class_id,to_class_id,transferred_by,reason) VALUES(?,?,?,?,?,?)").bind(id(),studentId,fromClass,toClass,u.id,"Year-end promotion "+current.name+" to "+targetYear));
            stmts.push(env.DB.prepare("INSERT INTO promotion_students(id,promotion_id,student_id,from_class_id,to_class_id,outcome) VALUES(?,?,?,?,?,'PROMOTE')").bind(id(),promotionId,studentId,fromClass,toClass));
            promoted++;
          }else if(outcome==="REPEAT"){
            stmts.push(env.DB.prepare("UPDATE students SET is_active=1,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(studentId));
            stmts.push(env.DB.prepare("INSERT INTO promotion_students(id,promotion_id,student_id,from_class_id,to_class_id,outcome) VALUES(?,?,?,?,?,'REPEAT')").bind(id(),promotionId,studentId,fromClass,fromClass));
            repeated++;
          }else{
            stmts.push(env.DB.prepare("UPDATE students SET is_active=0,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(studentId));
            stmts.push(env.DB.prepare("INSERT INTO promotion_students(id,promotion_id,student_id,from_class_id,to_class_id,outcome) VALUES(?,?,?,?,NULL,'LEFT')").bind(id(),promotionId,studentId,fromClass));
            left++;
          }
        }
      }

      const activeCount=await env.DB.prepare("SELECT COUNT(*) count FROM students WHERE is_active=1").first();
      const expected=Number(activeCount?.count||0);
      if(seenStudents.size!==expected)return out({error:"all_active_students_require_a_decision",expected,received:seenStudents.size},400);

      stmts.push(env.DB.prepare("UPDATE academic_years SET is_current=0 WHERE is_current=1"));
      stmts.push(env.DB.prepare("UPDATE academic_years SET is_current=1 WHERE id=?").bind(targetId));
      stmts.push(env.DB.prepare("UPDATE teacher_class_assignments SET is_active=0"));
      stmts.push(env.DB.prepare("DELETE FROM class_teacher_assignments"));
      for(const map of mappings){
        const toClass=map?.to_class_id?String(map.to_class_id):null,teacherId=map?.teacher_id?String(map.teacher_id):null;
        if(teacherId&&toClass){
          stmts.push(env.DB.prepare("INSERT INTO class_teacher_assignments(class_id,teacher_id,assigned_by) VALUES(?,?,?)").bind(toClass,teacherId,u.id));
          stmts.push(env.DB.prepare("INSERT INTO teacher_class_assignments(teacher_id,class_id,assigned_by,is_active) VALUES(?,?,?,1) ON CONFLICT(teacher_id,class_id) DO UPDATE SET is_active=1,assigned_by=excluded.assigned_by").bind(teacherId,toClass,u.id));
        }
      }
      stmts.push(env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) VALUES(?,?,?,?,?)").bind(u.id,"ACADEMIC_YEAR_PROMOTED","academic_year",targetId,JSON.stringify({from_year:current.name,to_year:targetYear,promoted,repeated,left,classes:mappings.length})));
      await env.DB.batch(stmts);
      return out({ok:true,promotion_id:promotionId,from_year:current.name,to_year:targetYear,promoted,repeated,left},201);
    }
    if(p==="/api/temporary-section-heads"&&req.method==="GET"){
      if(u.role!=="SECTION_HEAD")return out({error:"forbidden"},403);
      const primary=await env.DB.prepare("SELECT id FROM users WHERE role='SECTION_HEAD' ORDER BY created_at ASC LIMIT 1").first();
      if(!primary||primary.id!==u.id)return out({error:"primary_section_head_only"},403);
      const rr=await env.DB.prepare("SELECT id,full_name,username,created_at,is_active FROM users WHERE role='SECTION_HEAD' AND id<>? ORDER BY created_at DESC").bind(primary.id).all();
      return out({accounts:rr.results});
    }
    if(p==="/api/temporary-section-heads"&&req.method==="POST"){
      if(u.role!=="SECTION_HEAD")return out({error:"forbidden"},403);
      const primary=await env.DB.prepare("SELECT id FROM users WHERE role='SECTION_HEAD' ORDER BY created_at ASC LIMIT 1").first();
      if(!primary||primary.id!==u.id)return out({error:"primary_section_head_only"},403);
      const b=await json(req),name=String(b?.full_name||"").trim(),username=String(b?.username||"").trim().toLowerCase(),password=String(b?.password||"");
      if(isReservedTeacherUsername(username))return out({error:"teacher_id_reserved"},409);
       if(name.length<2||username.length<3||password.length<4||password.length>64)return out({error:"name_username_and_password_4_to_64_required"},400);
      if(await env.DB.prepare("SELECT 1 FROM users WHERE username=? COLLATE NOCASE").bind(username).first())return out({error:"username_already_exists"},409);
      const uid=id(),ph=await hashPassword(password);
      await env.DB.batch([env.DB.prepare("INSERT INTO users(id,full_name,email,username,password_hash,role,is_active) VALUES(?,?,?,?,?,'SECTION_HEAD',1)").bind(uid,name,username+'@temporary.local',username,ph),env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) VALUES(?,?,?,?,?)").bind(u.id,"TEMP_SECTION_HEAD_CREATED","user",uid,JSON.stringify({full_name:name,username}))]);
      return out({ok:true,account:{id:uid,full_name:name,username}},201);
    }
    const tsh=p.match(/^\/api\/temporary-section-heads\/([^/]+)$/);
    if(tsh&&req.method==="DELETE"){
      if(u.role!=="SECTION_HEAD")return out({error:"forbidden"},403);
      const primary=await env.DB.prepare("SELECT id FROM users WHERE role='SECTION_HEAD' ORDER BY created_at ASC LIMIT 1").first(),target=decodeURIComponent(tsh[1]);
      if(!primary||primary.id!==u.id)return out({error:"primary_section_head_only"},403);
      if(target===primary.id)return out({error:"cannot_delete_primary_section_head"},400);
      const account=await env.DB.prepare("SELECT id,username FROM users WHERE id=? AND role='SECTION_HEAD'").bind(target).first();if(!account)return out({error:"temporary_section_head_not_found"},404);
      await env.DB.batch([env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(target),env.DB.prepare("UPDATE users SET is_active=0,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(target),env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,old_values) VALUES(?,?,?,?,?)").bind(u.id,"TEMP_SECTION_HEAD_DELETED","user",target,JSON.stringify({username:account.username}))]);
      return out({ok:true});
    }
    if(p==="/api/profile"&&req.method==="PUT"){const b=await json(req);const name=String(b?.full_name||"").trim();if(name.length<2||name.length>100)return out({error:"name_must_be_2_to_100_characters"},400);await env.DB.prepare("UPDATE users SET full_name=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(name,u.id).run();await env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) VALUES(?,?,?,?,?)").bind(u.id,"PROFILE_UPDATED","user",u.id,JSON.stringify({full_name:name})).run();return out({user:{...u,full_name:name}})}
    if(p==="/api/profile/photo"&&req.method==="GET"){await ensureProfilePhotos(env);const row=await env.DB.prepare("SELECT data_url FROM user_profile_photos WHERE user_id=?").bind(u.id).first();return out({profile_photo:row?.data_url||null})}
    if(p==="/api/profile/photo"&&req.method==="PUT"){await ensureProfilePhotos(env);const b=await json(req),photo=String(b?.profile_photo||"");if(!/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(photo))return out({error:"invalid_profile_photo"},400);if(photo.length>750000)return out({error:"profile_photo_too_large"},413);await env.DB.prepare("INSERT INTO user_profile_photos(user_id,data_url,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(user_id) DO UPDATE SET data_url=excluded.data_url,updated_at=CURRENT_TIMESTAMP").bind(u.id,photo).run();await env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) VALUES(?,?,?,?,?)").bind(u.id,"PROFILE_PHOTO_UPDATED","user",u.id,JSON.stringify({has_photo:true})).run();return out({ok:true,profile_photo:photo})}
    if(p==="/api/profile/photo"&&req.method==="DELETE"){await ensureProfilePhotos(env);await env.DB.prepare("DELETE FROM user_profile_photos WHERE user_id=?").bind(u.id).run();await env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) VALUES(?,?,?,?,?)").bind(u.id,"PROFILE_PHOTO_REMOVED","user",u.id,JSON.stringify({has_photo:false})).run();return out({ok:true})}
    if(p==="/api/notifications"&&req.method==="GET"){const rr=await env.DB.prepare("SELECT n.id,n.type,n.title,n.message,n.class_id,n.is_read,n.created_at,s.full_name sender_name,c.display_name FROM notifications n LEFT JOIN users s ON s.id=n.sender_user_id LEFT JOIN classes c ON c.id=n.class_id WHERE n.recipient_user_id=? ORDER BY n.created_at DESC LIMIT 100").bind(u.id).all();return out({notifications:rr.results})}
    const nr=p.match(/^\/api\/notifications\/([^/]+)\/read$/);if(nr&&req.method==="POST"){const nid=decodeURIComponent(nr[1]);await env.DB.prepare("UPDATE notifications SET is_read=1,read_at=CURRENT_TIMESTAMP WHERE id=? AND recipient_user_id=?").bind(nid,u.id).run();return out({ok:true})}
    if(u.role==="SECTION_HEAD"&&p==="/api/notifications/pending-class"&&req.method==="POST"){const b=await json(req),cid=String(b?.class_id||"");if(!cid)return out({error:"class_id_required"},400);const cls=await env.DB.prepare("SELECT id,display_name FROM classes WHERE id=? AND is_active=1").bind(cid).first();if(!cls)return out({error:"class_not_found"},404);const teacher=await env.DB.prepare("SELECT u.id,u.full_name FROM class_teacher_assignments a JOIN users u ON u.id=a.teacher_id WHERE a.class_id=? AND u.is_active=1 LIMIT 1").bind(cid).first();if(!teacher)return out({error:"class_teacher_not_assigned"},409);const title="Attendance reminder: "+cls.display_name,message=String(b?.message||("Student attendance for "+cls.display_name+" is pending. Please complete and submit it as soon as possible.")).slice(0,500),nid=id();await env.DB.batch([env.DB.prepare("INSERT INTO notifications(id,recipient_user_id,sender_user_id,class_id,type,title,message) VALUES(?,?,?,?,?,?,?)").bind(nid,teacher.id,u.id,cid,"PENDING_ATTENDANCE",title,message),env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) VALUES(?,?,?,?,?)").bind(u.id,"PENDING_ATTENDANCE_NOTIFICATION_SENT","class",cid,JSON.stringify({recipient_user_id:teacher.id,recipient_name:teacher.full_name}))]);return out({ok:true,notification_id:nid,teacher:{id:teacher.id,full_name:teacher.full_name}},201)}
    if(p==="/api/period-attendance/today"&&req.method==="GET"){const noCache={"Cache-Control":"no-store, no-cache, must-revalidate","Pragma":"no-cache"};const date=url.searchParams.get("date")||new Date().toISOString().slice(0,10);let ca;if(u.role==="SECTION_HEAD"){const cid=url.searchParams.get("class_id");if(!cid)return out({error:"class_id_required"},400);ca=await env.DB.prepare("SELECT c.id class_id,c.display_name FROM classes c WHERE c.id=? AND c.is_active=1").bind(cid).first()}else{ca=await env.DB.prepare("SELECT c.id class_id,c.display_name FROM class_teacher_assignments a JOIN classes c ON c.id=a.class_id WHERE a.teacher_id=? AND c.is_active=1").bind(u.id).first()}if(!ca)return out({error:"class_teacher_not_assigned"},403);const existing=(await env.DB.prepare("SELECT period_no FROM class_periods WHERE class_id=?").bind(ca.class_id).all()).results;const nums=new Set(existing.map(x=>Number(x.period_no)));const seed=[];for(let n=1;n<=9;n++)if(!nums.has(n))seed.push(env.DB.prepare("INSERT INTO class_periods(id,class_id,period_no,subject,teacher_id,is_active) VALUES(?,?,?,?,NULL,1)").bind(id(),ca.class_id,n,"Period "+n));else seed.push(env.DB.prepare("UPDATE class_periods SET is_active=1 WHERE class_id=? AND period_no=?").bind(ca.class_id,n));if(seed.length)await env.DB.batch(seed);const rr=await env.DB.prepare("SELECT p.id,p.period_no,a.status FROM class_periods p LEFT JOIN period_teacher_attendance a ON a.period_id=p.id AND a.attendance_date=? WHERE p.class_id=? AND p.is_active=1 AND p.period_no BETWEEN 1 AND 9 ORDER BY p.period_no").bind(date,ca.class_id).all();return out({class_id:ca.class_id,class_name:ca.display_name,date,periods:rr.results},200,noCache)}
    if(p==="/api/period-attendance"&&req.method==="POST"){const b=await json(req);if(!/^\d{4}-\d{2}-\d{2}$/.test(b?.date||"")||!Array.isArray(b?.records))return out({error:"invalid_request"},400);let ca;if(u.role==="SECTION_HEAD"&&b.class_id)ca={class_id:b.class_id};else ca=await env.DB.prepare("SELECT class_id FROM class_teacher_assignments WHERE teacher_id=?").bind(u.id).first();if(!ca)return out({error:"class_teacher_not_assigned"},403);const ps=(await env.DB.prepare("SELECT id FROM class_periods WHERE class_id=? AND is_active=1 AND period_no BETWEEN 1 AND 9").bind(ca.class_id).all()).results;const ids=new Set(ps.map(x=>x.id)),valid=new Set(["ARRIVED","NOT_ARRIVED","DELAYED","RELIEF","NOT_ARRIVED_RELIEF"]);if(b.records.length!==ps.length||b.records.some(x=>!ids.has(x.period_id)||!valid.has(x.status)))return out({error:"incomplete_or_invalid_period_register"},400);for(const r of b.records)await env.DB.prepare("INSERT INTO period_teacher_attendance(id,class_id,period_id,attendance_date,status,marked_by) VALUES(?,?,?,?,?,?) ON CONFLICT(period_id,attendance_date) DO UPDATE SET status=excluded.status,marked_by=excluded.marked_by,updated_at=CURRENT_TIMESTAMP").bind(id(),ca.class_id,r.period_id,b.date,r.status,u.id).run();const existed=await env.DB.prepare("SELECT 1 ok FROM period_teacher_attendance WHERE class_id=? AND attendance_date=? LIMIT 1").bind(ca.class_id,b.date).first();const cls=await env.DB.prepare("SELECT display_name FROM classes WHERE id=?").bind(ca.class_id).first();const heads=(await env.DB.prepare("SELECT id FROM users WHERE role='SECTION_HEAD' AND is_active=1").all()).results;const notificationStatements=[];for(const h of heads){const existingNotice=await env.DB.prepare("SELECT id FROM notifications WHERE recipient_user_id=? AND sender_user_id=? AND class_id=? AND type='PERIOD_ATTENDANCE_SUBMITTED' AND message LIKE ? ORDER BY created_at DESC LIMIT 1").bind(h.id,u.id,ca.class_id,"%"+b.date+"%").first();const title=(existed?"Teacher register resubmitted: ":"Teacher register submitted: ")+(cls?.display_name||"Class"),message=(cls?.display_name||"Class")+" teacher attendance register for "+b.date+" was "+(existed?"updated and resubmitted.":"submitted.");if(existingNotice)notificationStatements.push(env.DB.prepare("UPDATE notifications SET title=?,message=?,is_read=0,read_at=NULL,created_at=CURRENT_TIMESTAMP WHERE id=?").bind(title,message,existingNotice.id));else notificationStatements.push(env.DB.prepare("INSERT INTO notifications(id,recipient_user_id,sender_user_id,class_id,type,title,message) VALUES(?,?,?,?,?,?,?)").bind(id(),h.id,u.id,ca.class_id,"PERIOD_ATTENDANCE_SUBMITTED",title,message))}if(notificationStatements.length)await env.DB.batch(notificationStatements);await env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) VALUES(?,?,?,?,?)").bind(u.id,existed?"PERIOD_ATTENDANCE_RESUBMITTED":"PERIOD_ATTENDANCE_SUBMITTED","class",ca.class_id,JSON.stringify({date:b.date,count:b.records.length,resubmission:!!existed})).run();return out({ok:true,notified_section_heads:heads.length})}
    if(p==="/api/period-history"&&req.method==="GET"){let cid=url.searchParams.get("class_id");if(u.role!=="SECTION_HEAD"){const a=await env.DB.prepare("SELECT class_id FROM class_teacher_assignments WHERE teacher_id=?").bind(u.id).first();cid=a?.class_id||null}if(!cid)return out({error:"class_id_required"},400);if(u.role!=="SECTION_HEAD"&&!await env.DB.prepare("SELECT 1 FROM class_teacher_assignments WHERE teacher_id=? AND class_id=?").bind(u.id,cid).first())return out({error:"forbidden"},403);const from=url.searchParams.get("from")||"0000-01-01",to=url.searchParams.get("to")||"9999-12-31";const rr=await env.DB.prepare("SELECT a.attendance_date,c.display_name,COUNT(a.id) completed,(SELECT COUNT(*) FROM class_periods p2 WHERE p2.class_id=a.class_id AND p2.is_active=1) total,MAX(a.updated_at) updated_at FROM period_teacher_attendance a JOIN classes c ON c.id=a.class_id WHERE a.class_id=? AND a.attendance_date BETWEEN ? AND ? GROUP BY a.attendance_date,a.class_id,c.display_name ORDER BY a.attendance_date DESC LIMIT 365").bind(cid,from,to).all();const dd=await env.DB.prepare("SELECT a.attendance_date,c.display_name,p.period_no,p.subject,u2.full_name teacher_name,a.status,a.updated_at FROM period_teacher_attendance a JOIN classes c ON c.id=a.class_id JOIN class_periods p ON p.id=a.period_id LEFT JOIN users u2 ON u2.id=p.teacher_id WHERE a.class_id=? AND a.attendance_date BETWEEN ? AND ? ORDER BY a.attendance_date DESC,p.period_no ASC").bind(cid,from,to).all();const byDate={};for(const x of dd.results){(byDate[x.attendance_date]??=[]).push({period_no:x.period_no,subject:x.subject,teacher_name:x.teacher_name,status:x.status,updated_at:x.updated_at})}return out({history:rr.results.map(x=>({...x,periods:byDate[x.attendance_date]||[]}))})}
    if(u.role==="SECTION_HEAD"&&p==="/api/timetable"&&req.method==="GET"){const cid=url.searchParams.get("class_id");if(!cid)return out({error:"class_id_required"},400);const rr=await env.DB.prepare("SELECT p.id,p.period_no,p.subject,p.teacher_id,u.full_name teacher_name FROM class_periods p LEFT JOIN users u ON u.id=p.teacher_id WHERE p.class_id=? AND p.is_active=1 ORDER BY p.period_no").bind(cid).all();return out({periods:rr.results})}
    if(u.role==="SECTION_HEAD"&&p==="/api/timetable"&&req.method==="PUT"){const b=await json(req);if(!b?.class_id||!Array.isArray(b?.periods)||b.periods.length>9)return out({error:"invalid_request"},400);const seen=new Set();for(const x of b.periods){const n=Number(x.period_no);if(!Number.isInteger(n)||n<1||n>9||seen.has(n)||!String(x.subject||"").trim())return out({error:"invalid_periods"},400);seen.add(n)}await env.DB.prepare("UPDATE class_periods SET is_active=0 WHERE class_id=?").bind(b.class_id).run();for(const x of b.periods){const old=await env.DB.prepare("SELECT id FROM class_periods WHERE class_id=? AND period_no=?").bind(b.class_id,Number(x.period_no)).first();if(old)await env.DB.prepare("UPDATE class_periods SET subject=?,teacher_id=?,is_active=1 WHERE id=?").bind(String(x.subject).trim(),x.teacher_id||null,old.id).run();else await env.DB.prepare("INSERT INTO class_periods(id,class_id,period_no,subject,teacher_id,is_active) VALUES(?,?,?,?,?,1)").bind(id(),b.class_id,Number(x.period_no),String(x.subject).trim(),x.teacher_id||null).run()}await env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) VALUES(?,?,?,?,?)").bind(u.id,"TIMETABLE_UPDATED","class",b.class_id,JSON.stringify({periods:b.periods.length})).run();return out({ok:true})}
    if(p==="/api/auth/logout"&&req.method==="POST"){const h=req.headers.get("authorization").slice(7);await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?").bind(await sha256(h)).run();return out({ok:true})}
    if(u.role==="SECTION_HEAD"&&p==="/api/grades"&&req.method==="GET"){
      const grades=(await env.DB.prepare("SELECT id,name,sort_order,is_active FROM grades WHERE is_active=1 ORDER BY sort_order,name").all()).results;
      for(const g of grades){
        g.classes=(await env.DB.prepare("SELECT id,name,display_name,is_active FROM classes WHERE grade_id=? AND is_active=1 ORDER BY display_name").bind(g.id).all()).results;
      }
      return out({grades});
    }
    if(u.role==="SECTION_HEAD"&&p==="/api/grades"&&req.method==="POST"){
      const b=await json(req),gradeName=String(b?.grade||"").trim(),className=String(b?.class_name||"").trim();
      if(!gradeName||gradeName.length>40||className.length>40)return out({error:"invalid_grade_or_class"},400);

      let grade=await env.DB.prepare("SELECT id,name,is_active FROM grades WHERE name=? COLLATE NOCASE LIMIT 1").bind(gradeName).first();
      let gradeCreated=false;
      if(!grade){
        const gid=id(),numeric=Number(gradeName),maxRow=await env.DB.prepare("SELECT COALESCE(MAX(sort_order),0) max_sort FROM grades").first();
        const sortOrder=Number.isFinite(numeric)?Math.trunc(numeric):Number(maxRow?.max_sort||0)+1;
        await env.DB.prepare("INSERT INTO grades(id,name,sort_order,is_active) VALUES(?,?,?,1)").bind(gid,gradeName,sortOrder).run();
        grade={id:gid,name:gradeName,is_active:1};gradeCreated=true;
      }else if(!Number(grade.is_active)){
        await env.DB.prepare("UPDATE grades SET is_active=1 WHERE id=?").bind(grade.id).run();
        grade.is_active=1;
      }

      let cls=null;
      if(className){
        const existing=await env.DB.prepare("SELECT id,name,display_name,is_active FROM classes WHERE grade_id=? AND name=? COLLATE NOCASE LIMIT 1").bind(grade.id,className).first();
        if(existing&&Number(existing.is_active))return out({error:"class_already_exists"},409);
        const displayName=gradeName+"-"+className;
        const displayConflict=await env.DB.prepare("SELECT id FROM classes WHERE display_name=? COLLATE NOCASE AND grade_id<>? LIMIT 1").bind(displayName,grade.id).first();
        if(displayConflict)return out({error:"class_display_name_exists"},409);
        if(existing){
          await env.DB.prepare("UPDATE classes SET is_active=1,display_name=? WHERE id=?").bind(displayName,existing.id).run();
          cls={...existing,display_name:displayName,is_active:1};
        }else{
          const cid=id();
          await env.DB.prepare("INSERT INTO classes(id,grade_id,name,display_name,is_active) VALUES(?,?,?,?,1)").bind(cid,grade.id,className,displayName).run();
          cls={id:cid,name:className,display_name:displayName,is_active:1};
        }
      }

      await env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) VALUES(?,?,?,?,?)").bind(
        u.id,className?"GRADE_CLASS_ADDED":"GRADE_ADDED","grade",grade.id,
        JSON.stringify({grade:gradeName,class_name:className||null,grade_created:gradeCreated,class_id:cls?.id||null})
      ).run();
      return out({ok:true,grade:{id:grade.id,name:grade.name},class:cls},201);
    }
    const gradeDelete=p.match(/^\/api\/grades\/([^/]+)$/);
    if(u.role==="SECTION_HEAD"&&gradeDelete&&req.method==="DELETE"){
      const gradeId=decodeURIComponent(gradeDelete[1]);
      const grade=await env.DB.prepare("SELECT id,name FROM grades WHERE id=?").bind(gradeId).first();
      if(!grade)return out({error:"grade_not_found"},404);
      const classCount=await env.DB.prepare("SELECT COUNT(*) count FROM classes WHERE grade_id=?").bind(gradeId).first();
      if(Number(classCount?.count||0)>0)return out({error:"grade_has_classes",class_count:Number(classCount.count)},409);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM grades WHERE id=?").bind(gradeId),
        env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,old_values) VALUES(?,?,?,?,?)").bind(u.id,"GRADE_PERMANENTLY_DELETED","grade",gradeId,JSON.stringify({name:grade.name}))
      ]);
      return out({ok:true});
    }

    const classDelete=p.match(/^\/api\/classes\/([^/]+)$/);
    if(u.role==="SECTION_HEAD"&&classDelete&&req.method==="DELETE"){
      const classId=decodeURIComponent(classDelete[1]);
      const cls=await env.DB.prepare("SELECT id,grade_id,name,display_name FROM classes WHERE id=?").bind(classId).first();
      if(!cls)return out({error:"class_not_found"},404);
      const deps=await Promise.all([
        env.DB.prepare("SELECT COUNT(*) count FROM students WHERE class_id=?").bind(classId).first(),
        env.DB.prepare("SELECT COUNT(*) count FROM attendance_sessions WHERE class_id=?").bind(classId).first(),
        env.DB.prepare("SELECT COUNT(*) count FROM teacher_class_assignments WHERE class_id=?").bind(classId).first(),
        env.DB.prepare("SELECT COUNT(*) count FROM class_teacher_assignments WHERE class_id=?").bind(classId).first(),
        env.DB.prepare("SELECT COUNT(*) count FROM class_periods WHERE class_id=?").bind(classId).first(),
        env.DB.prepare("SELECT COUNT(*) count FROM student_class_history WHERE from_class_id=? OR to_class_id=?").bind(classId,classId).first(),
        env.DB.prepare("SELECT COUNT(*) count FROM promotion_class_mappings WHERE from_class_id=? OR to_class_id=?").bind(classId,classId).first(),
        env.DB.prepare("SELECT COUNT(*) count FROM promotion_students WHERE from_class_id=? OR to_class_id=?").bind(classId,classId).first(),
        env.DB.prepare("SELECT COUNT(*) count FROM class_teacher_history WHERE class_id=?").bind(classId).first()
      ]);
      const total=deps.reduce((sum,row)=>sum+Number(row?.count||0),0);
      if(total>0)return out({error:"class_has_records",dependency_count:total},409);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM classes WHERE id=?").bind(classId),
        env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,old_values) VALUES(?,?,?,?,?)").bind(u.id,"CLASS_PERMANENTLY_DELETED","class",classId,JSON.stringify({grade_id:cls.grade_id,name:cls.name,display_name:cls.display_name}))
      ]);
      return out({ok:true});
    }

    if(p==="/api/classes"&&req.method==="GET"){
      const q=u.role==="SECTION_HEAD"?"SELECT * FROM classes WHERE is_active=1 ORDER BY display_name":"SELECT c.* FROM classes c JOIN teacher_class_assignments a ON a.class_id=c.id WHERE a.teacher_id=? AND a.is_active=1 AND c.is_active=1 ORDER BY c.display_name";
      const r=u.role==="SECTION_HEAD"?await env.DB.prepare(q).all():await env.DB.prepare(q).bind(u.id).all();return out({classes:r.results});
    }
    const sm=p.match(/^\/api\/classes\/([^/]+)\/students$/);
    if(sm&&req.method==="GET"){const classId=decodeURIComponent(sm[1]);if(!await canClass(env,u,classId))return out({error:"forbidden"},403);const r=await env.DB.prepare("SELECT id,admission_number,full_name,class_id FROM students WHERE class_id=? AND is_active=1 ORDER BY admission_number COLLATE NOCASE,full_name").bind(classId).all();return out({students:r.results})}
    if(p==="/api/attendance/status"&&req.method==="GET"){const cid=url.searchParams.get("class_id"),date=url.searchParams.get("date")||new Date().toISOString().slice(0,10);if(!cid)return out({error:"class_id_required"},400);if(!await canClass(env,u,cid))return out({error:"forbidden"},403);const s=await env.DB.prepare("SELECT id,submitted_at FROM attendance_sessions WHERE class_id=? AND attendance_date=?").bind(cid,date).first();const totalRow=await env.DB.prepare("SELECT COUNT(*) total FROM students WHERE class_id=? AND is_active=1").bind(cid).first();const total=Number(totalRow?.total||0);if(!s)return out({class_id:cid,date,session_id:null,total,marked:0,present:0,absent:0,complete:false});const counts=await env.DB.prepare("SELECT COUNT(ar.id) marked,COALESCE(SUM(CASE WHEN ar.status='PRESENT' THEN 1 ELSE 0 END),0) present,COALESCE(SUM(CASE WHEN ar.status='ABSENT' THEN 1 ELSE 0 END),0) absent FROM attendance_records ar JOIN students st ON st.id=ar.student_id WHERE ar.session_id=? AND st.class_id=? AND st.is_active=1").bind(s.id,cid).first();const marked=Number(counts?.marked||0);return out({class_id:cid,date,session_id:s.id,submitted_at:s.submitted_at,total,marked,present:Number(counts?.present||0),absent:Number(counts?.absent||0),complete:total>0&&marked===total})}
    if(p==="/api/attendance"&&req.method==="POST"){
      const b=await json(req);if(!b?.class_id||!/^\d{4}-\d{2}-\d{2}$/.test(b?.date||"")||!Array.isArray(b?.records))return out({error:"invalid_request"},400);
      if(!await canClass(env,u,b.class_id))return out({error:"forbidden"},403);
      const blocked=await env.DB.prepare("SELECT 1 FROM school_days WHERE day=? AND day_type IN ('WEEKEND','HOLIDAY','SPECIAL_HOLIDAY')").bind(b.date).first();if(blocked)return out({error:"not_a_school_day"},409);
      const students=(await env.DB.prepare("SELECT id FROM students WHERE class_id=? AND is_active=1").bind(b.class_id).all()).results;const allowed=new Set(students.map(x=>x.id));
      if(!students.length||b.records.length!==students.length||new Set(b.records.map(x=>x.student_id)).size!==students.length||b.records.some(x=>!allowed.has(x.student_id)||!["PRESENT","ABSENT"].includes(x.status)))return out({error:"incomplete_or_invalid_register"},400);
      const existing=await env.DB.prepare("SELECT id FROM attendance_sessions WHERE class_id=? AND attendance_date=?").bind(b.class_id,b.date).first();
      if(existing){
        const current=(await env.DB.prepare("SELECT id,student_id,status FROM attendance_records WHERE session_id=?").bind(existing.id).all()).results;
        const byStudent=new Map(current.map(x=>[x.student_id,x])),incoming=new Map(b.records.map(x=>[x.student_id,x.status])),stmts=[];let changed=0,added=0;
        for(const st of students){const rec=byStudent.get(st.id),next=incoming.get(st.id);if(rec){if(rec.status!==next){stmts.push(env.DB.prepare("INSERT INTO attendance_changes(id,attendance_record_id,old_status,new_status,changed_by,reason) VALUES(?,?,?,?,?,?)").bind(id(),rec.id,rec.status,next,u.id,"Register edited and resubmitted"));stmts.push(env.DB.prepare("UPDATE attendance_records SET status=?,marked_by=? WHERE id=?").bind(next,u.id,rec.id));changed++}}else{stmts.push(env.DB.prepare("INSERT INTO attendance_records(id,session_id,student_id,status,marked_by) VALUES(?,?,?,?,?)").bind(id(),existing.id,st.id,next,u.id));added++}}
        stmts.push(env.DB.prepare("UPDATE attendance_sessions SET submitted_by=?,submitted_at=CURRENT_TIMESTAMP WHERE id=?").bind(u.id,existing.id));
        stmts.push(env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) VALUES(?,?,?,?,?)").bind(u.id,"ATTENDANCE_RESUBMITTED","attendance_session",existing.id,JSON.stringify({class_id:b.class_id,date:b.date,changed,added,total:students.length})));
        const heads=(await env.DB.prepare("SELECT id FROM users WHERE role='SECTION_HEAD' AND is_active=1").all()).results,cls=await env.DB.prepare("SELECT display_name FROM classes WHERE id=?").bind(b.class_id).first();
        if(u.role!=="SECTION_HEAD")for(const h of heads)stmts.push(env.DB.prepare("INSERT INTO notifications(id,recipient_user_id,sender_user_id,class_id,type,title,message) VALUES(?,?,?,?,?,?,?)").bind(id(),h.id,u.id,b.class_id,"STUDENT_ATTENDANCE_RESUBMITTED","Student register resubmitted: "+(cls?.display_name||"Class"),(cls?.display_name||"Class")+" student attendance register for "+b.date+" was edited and resubmitted."));
        await env.DB.batch(stmts);return out({ok:true,session_id:existing.id,resubmitted:true,changed,added},200);
      }
      const sid=id();const stmts=[env.DB.prepare("INSERT INTO attendance_sessions(id,class_id,attendance_date,submitted_by) VALUES(?,?,?,?)").bind(sid,b.class_id,b.date,u.id)];
      for(const r of b.records)stmts.push(env.DB.prepare("INSERT INTO attendance_records(id,session_id,student_id,status,marked_by) VALUES(?,?,?,?,?)").bind(id(),sid,r.student_id,r.status,u.id));
      stmts.push(env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) VALUES(?,?,?,?,?)").bind(u.id,"ATTENDANCE_SUBMITTED","attendance_session",sid,JSON.stringify({class_id:b.class_id,date:b.date,count:b.records.length})));
      await env.DB.batch(stmts);return out({ok:true,session_id:sid},201);
    }
    if(p==="/api/dashboard/today"&&req.method==="GET"){const noCache={"Cache-Control":"no-store, no-cache, must-revalidate","Pragma":"no-cache"};
      if(u.role!=="SECTION_HEAD")return out({error:"forbidden"},403);const date=url.searchParams.get("date")||new Date().toISOString().slice(0,10);
      const r=await env.DB.prepare(`SELECT c.id class_id,c.display_name,s.id session_id,s.submitted_at,(SELECT COUNT(*) FROM students st WHERE st.class_id=c.id AND st.is_active=1) total,COALESCE((SELECT COUNT(*) FROM attendance_records ar JOIN students st ON st.id=ar.student_id WHERE ar.session_id=s.id AND st.class_id=c.id AND st.is_active=1),0) marked,COALESCE((SELECT COUNT(*) FROM attendance_records ar JOIN students st ON st.id=ar.student_id WHERE ar.session_id=s.id AND st.class_id=c.id AND st.is_active=1 AND ar.status='PRESENT'),0) present,COALESCE((SELECT COUNT(*) FROM attendance_records ar JOIN students st ON st.id=ar.student_id WHERE ar.session_id=s.id AND st.class_id=c.id AND st.is_active=1 AND ar.status='ABSENT'),0) absent,COALESCE((SELECT COUNT(*) FROM attendance_records ar JOIN students st ON st.id=ar.student_id WHERE ar.session_id=s.id AND st.class_id=c.id AND st.is_active=1 AND ar.status='LATE'),0) late FROM classes c LEFT JOIN attendance_sessions s ON s.class_id=c.id AND s.attendance_date=? WHERE c.is_active=1 ORDER BY c.display_name`).bind(date).all();return out({date,classes:r.results},200,noCache);
    }

    const studentNotes=p.match(/^\/api\/students\/([^/]+)\/notes$/);
    if(studentNotes&&req.method==="GET"){
      await ensureStudentNotes(env);
      const sid=decodeURIComponent(studentNotes[1]),student=await env.DB.prepare("SELECT id,class_id FROM students WHERE id=? AND is_active=1").bind(sid).first();
      if(!student)return out({error:"student_not_found"},404);
      if(!await canClass(env,u,student.class_id))return out({error:"forbidden"},403);
      const rr=await env.DB.prepare("SELECT n.id,n.note,n.created_at,n.created_by,u.full_name created_by_name,u.role created_by_role FROM student_notes n JOIN users u ON u.id=n.created_by WHERE n.student_id=? ORDER BY n.created_at DESC,n.id DESC LIMIT 200").bind(sid).all();
      return out({notes:rr.results});
    }
    if(studentNotes&&req.method==="POST"){
      await ensureStudentNotes(env);
      const sid=decodeURIComponent(studentNotes[1]),student=await env.DB.prepare("SELECT id,class_id,full_name,admission_number FROM students WHERE id=? AND is_active=1").bind(sid).first();
      if(!student)return out({error:"student_not_found"},404);
      if(!await canClass(env,u,student.class_id))return out({error:"forbidden"},403);
      const b=await json(req),note=String(b?.note||"").trim();
      if(!note)return out({error:"note_required"},400);
      if(note.length>1000)return out({error:"note_too_long"},400);
      const nid=id();
      await env.DB.batch([
        env.DB.prepare("INSERT INTO student_notes(id,student_id,created_by,note) VALUES(?,?,?,?)").bind(nid,sid,u.id,note),
        env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) VALUES(?,?,?,?,?)").bind(u.id,"STUDENT_NOTE_ADDED","student",sid,JSON.stringify({admission_number:student.admission_number,note_length:note.length}))
      ]);
      const row=await env.DB.prepare("SELECT n.id,n.note,n.created_at,n.created_by,u.full_name created_by_name,u.role created_by_role FROM student_notes n JOIN users u ON u.id=n.created_by WHERE n.id=?").bind(nid).first();
      return out({ok:true,note:row},201);
    }

    const studentNoteDelete=p.match(/^\/api\/students\/([^/]+)\/notes\/([^/]+)$/);
    if(studentNoteDelete&&req.method==="DELETE"){
      await ensureStudentNotes(env);
      const sid=decodeURIComponent(studentNoteDelete[1]),nid=decodeURIComponent(studentNoteDelete[2]);
      const student=await env.DB.prepare("SELECT id,class_id FROM students WHERE id=? AND is_active=1").bind(sid).first();
      if(!student)return out({error:"student_not_found"},404);
      if(!await canClass(env,u,student.class_id))return out({error:"forbidden"},403);
      const note=await env.DB.prepare("SELECT id,created_by,note FROM student_notes WHERE id=? AND student_id=?").bind(nid,sid).first();
      if(!note)return out({error:"note_not_found"},404);
      if(u.role!=="SECTION_HEAD"&&note.created_by!==u.id)return out({error:"note_owner_only"},403);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM student_notes WHERE id=? AND student_id=?").bind(nid,sid),
        env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,old_values) VALUES(?,?,?,?,?)").bind(u.id,"STUDENT_NOTE_DELETED","student",sid,JSON.stringify({note_id:nid,note:note.note}))
      ]);
      return out({ok:true});
    }

    if(p==="/api/student-notes/delete"&&req.method==="POST"){
      await ensureStudentNotes(env);
      const body=await json(req),sid=String(body?.student_id||""),nid=String(body?.note_id||"");
      if(!sid||!nid)return out({error:"student_id_and_note_id_required"},400);
      const student=await env.DB.prepare("SELECT id,class_id FROM students WHERE id=? AND is_active=1").bind(sid).first();
      if(!student)return out({error:"student_not_found"},404);
      if(!await canClass(env,u,student.class_id))return out({error:"forbidden"},403);
      const note=await env.DB.prepare("SELECT id,created_by,note FROM student_notes WHERE id=? AND student_id=?").bind(nid,sid).first();
      if(!note)return out({error:"note_not_found"},404);
      if(u.role!=="SECTION_HEAD"&&String(note.created_by)!==String(u.id))return out({error:"note_owner_only"},403);
      await env.DB.prepare("DELETE FROM student_notes WHERE id=? AND student_id=?").bind(nid,sid).run();
      await env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,old_values) VALUES(?,?,?,?,?)").bind(u.id,"STUDENT_NOTE_DELETED","student",sid,JSON.stringify({note_id:nid,note:note.note})).run();
      return out({ok:true});
    }

    if(p==="/api/student-records"&&req.method==="GET"){let rr;if(u.role==="SECTION_HEAD")rr=await env.DB.prepare("SELECT s.id,s.admission_number,s.full_name,s.class_id,s.is_active,c.display_name FROM students s JOIN classes c ON c.id=s.class_id ORDER BY c.display_name,s.full_name").all();else rr=await env.DB.prepare("SELECT s.id,s.admission_number,s.full_name,s.class_id,s.is_active,c.display_name FROM students s JOIN classes c ON c.id=s.class_id JOIN teacher_class_assignments a ON a.class_id=s.class_id WHERE a.teacher_id=? AND a.is_active=1 ORDER BY c.display_name,s.full_name").bind(u.id).all();return out({students:rr.results})}
    const studentDelete=p.match(/^\/api\/students\/([^/]+)$/);if(studentDelete&&req.method==="DELETE"){if(u.role==="SECTION_HEAD"&&!await isPrimarySectionHead(env,u))return out({error:"primary_section_head_only"},403);const sid=decodeURIComponent(studentDelete[1]);const st=await env.DB.prepare("SELECT id,class_id FROM students WHERE id=?").bind(sid).first();if(!st)return out({error:"not_found"},404);if(!await canClass(env,u,st.class_id))return out({error:"forbidden"},403);const recs=(await env.DB.prepare("SELECT id FROM attendance_records WHERE student_id=?").bind(sid).all()).results;await ensureStudentNotes(env);const stmts=[];for(const r of recs)stmts.push(env.DB.prepare("DELETE FROM attendance_changes WHERE attendance_record_id=?").bind(r.id));stmts.push(env.DB.prepare("DELETE FROM student_notes WHERE student_id=?").bind(sid));stmts.push(env.DB.prepare("DELETE FROM attendance_records WHERE student_id=?").bind(sid));stmts.push(env.DB.prepare("DELETE FROM student_class_history WHERE student_id=?").bind(sid));stmts.push(env.DB.prepare("DELETE FROM students WHERE id=?").bind(sid));stmts.push(env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id) VALUES(?,?,?,?)").bind(u.id,"STUDENT_PERMANENTLY_DELETED","student",sid));await env.DB.batch(stmts);return out({ok:true})}
    if(u.role==="SECTION_HEAD"&&p==="/api/students"&&req.method==="GET"){const r=await env.DB.prepare("SELECT s.*,c.display_name FROM students s JOIN classes c ON c.id=s.class_id ORDER BY c.display_name,s.admission_number,s.full_name").all();return out({students:r.results})}
    if(u.role==="SECTION_HEAD"&&p==="/api/students"&&req.method==="POST"){const b=await json(req);if(!b?.admission_number||!b?.full_name||!b?.class_id)return out({error:"invalid_request"},400);const sid=id();try{await env.DB.prepare("INSERT INTO students(id,admission_number,full_name,class_id) VALUES(?,?,?,?)").bind(sid,b.admission_number.trim(),b.full_name.trim(),b.class_id).run()}catch(e){if(String(e).includes("UNIQUE"))return out({error:"admission_number_exists"},409);throw e}await env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) VALUES(?,?,?,?,?)").bind(u.id,"STUDENT_CREATED","student",sid,JSON.stringify(b)).run();return out({ok:true,id:sid},201)}
    const stu=p.match(/^\/api\/students\/([^/]+)$/);if(u.role==="SECTION_HEAD"&&stu&&req.method==="PUT"){const b=await json(req),sid=decodeURIComponent(stu[1]);const old=await env.DB.prepare("SELECT * FROM students WHERE id=?").bind(sid).first();if(!old)return out({error:"not_found"},404);if(b.class_id&&b.class_id!==old.class_id)await env.DB.prepare("INSERT INTO student_class_history(id,student_id,from_class_id,to_class_id,transferred_by,reason) VALUES(?,?,?,?,?,?)").bind(id(),sid,old.class_id,b.class_id,u.id,b.reason||null).run();await env.DB.prepare("UPDATE students SET admission_number=COALESCE(?,admission_number),full_name=COALESCE(?,full_name),class_id=COALESCE(?,class_id),is_active=COALESCE(?,is_active),updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(b.admission_number??null,b.full_name??null,b.class_id??null,b.is_active===undefined?null:(b.is_active?1:0),sid).run();await env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,old_values,new_values) VALUES(?,?,?,?,?,?)").bind(u.id,"STUDENT_UPDATED","student",sid,JSON.stringify(old),JSON.stringify(b)).run();return out({ok:true})}
    if(u.role==="SECTION_HEAD"&&p==="/api/teachers"&&req.method==="GET"){await ensureProfilePhotos(env);const r=await env.DB.prepare("SELECT u.id,u.full_name,u.username,u.is_active,u.created_at,p.data_url profile_photo FROM users u LEFT JOIN user_profile_photos p ON p.user_id=u.id WHERE u.role='TEACHER' ORDER BY u.full_name").all();for(const t of r.results){t.classes=(await env.DB.prepare("SELECT c.id,c.display_name FROM teacher_class_assignments a JOIN classes c ON c.id=a.class_id WHERE a.teacher_id=? AND a.is_active=1 ORDER BY c.display_name").bind(t.id).all()).results;const ct=await env.DB.prepare("SELECT c.id,c.display_name FROM class_teacher_assignments a JOIN classes c ON c.id=a.class_id WHERE a.teacher_id=? LIMIT 1").bind(t.id).first();t.class_teacher_of=ct||null}return out({teachers:r.results})}
    if(u.role==="SECTION_HEAD"&&p==="/api/teachers"&&req.method==="POST"){const b=await json(req);if(!b?.full_name||!b?.username||!b?.password||b.password.length<10)return out({error:"invalid_request"},400);if(isReservedTeacherUsername(b.username))return out({error:"teacher_id_reserved"},409);const tid=id(),ph=await hashPassword(b.password);try{await env.DB.prepare("INSERT INTO users(id,full_name,email,username,password_hash,role) VALUES(?,?,?,?,?,'TEACHER')").bind(tid,b.full_name.trim(),b.username.trim().toLowerCase()+"@local.invalid",b.username.trim().toLowerCase(),ph).run()}catch(e){if(String(e).includes("UNIQUE"))return out({error:"username_exists"},409);throw e}for(const cid of (b.class_ids||[]))await env.DB.prepare("INSERT OR REPLACE INTO teacher_class_assignments(teacher_id,class_id,assigned_by,is_active) VALUES(?,?,?,1)").bind(tid,cid,u.id).run();if(b.class_teacher_id){await env.DB.prepare("DELETE FROM class_teacher_assignments WHERE teacher_id=? OR class_id=?").bind(tid,b.class_teacher_id).run();await env.DB.prepare("INSERT INTO class_teacher_assignments(class_id,teacher_id,assigned_by) VALUES(?,?,?)").bind(b.class_teacher_id,tid,u.id).run();await env.DB.prepare("INSERT INTO teacher_class_assignments(teacher_id,class_id,assigned_by,is_active) VALUES(?,?,?,1) ON CONFLICT(teacher_id,class_id) DO UPDATE SET is_active=1,assigned_by=excluded.assigned_by").bind(tid,b.class_teacher_id,u.id).run()}await env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) VALUES(?,?,?,?,?)").bind(u.id,"TEACHER_CREATED","user",tid,JSON.stringify({full_name:b.full_name,username:b.username,class_ids:b.class_ids||[],class_teacher_id:b.class_teacher_id||null})).run();return out({ok:true,id:tid},201)}
    const teacherDelete=p.match(/^\/api\/teachers\/([^/]+)$/);if(u.role==="SECTION_HEAD"&&teacherDelete&&req.method==="DELETE"){if(!await isPrimarySectionHead(env,u))return out({error:"primary_section_head_only"},403);const tid=decodeURIComponent(teacherDelete[1]);const t=await env.DB.prepare("SELECT id,full_name,username FROM users WHERE id=? AND role='TEACHER'").bind(tid).first();if(!t)return out({error:"not_found"},404);await ensureProfilePhotos(env);const stmts=[];stmts.push(env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(tid));stmts.push(env.DB.prepare("DELETE FROM user_profile_photos WHERE user_id=?").bind(tid));stmts.push(env.DB.prepare("DELETE FROM class_teacher_assignments WHERE teacher_id=?").bind(tid));stmts.push(env.DB.prepare("DELETE FROM teacher_class_assignments WHERE teacher_id=?").bind(tid));stmts.push(env.DB.prepare("UPDATE class_periods SET teacher_id=NULL WHERE teacher_id=?").bind(tid));stmts.push(env.DB.prepare("DELETE FROM period_teacher_attendance WHERE marked_by=?").bind(tid));stmts.push(env.DB.prepare("DELETE FROM attendance_changes WHERE changed_by=? OR attendance_record_id IN (SELECT ar.id FROM attendance_records ar JOIN attendance_sessions s ON s.id=ar.session_id WHERE ar.marked_by=? OR s.submitted_by=?)").bind(tid,tid,tid));stmts.push(env.DB.prepare("DELETE FROM attendance_records WHERE marked_by=? OR session_id IN (SELECT id FROM attendance_sessions WHERE submitted_by=?)").bind(tid,tid));stmts.push(env.DB.prepare("DELETE FROM attendance_sessions WHERE submitted_by=?").bind(tid));stmts.push(env.DB.prepare("UPDATE audit_logs SET user_id=NULL WHERE user_id=?").bind(tid));stmts.push(env.DB.prepare("UPDATE school_days SET created_by=NULL WHERE created_by=?").bind(tid));stmts.push(env.DB.prepare("UPDATE system_settings SET updated_by=NULL WHERE updated_by=?").bind(tid));stmts.push(env.DB.prepare("DELETE FROM notifications WHERE recipient_user_id=? OR sender_user_id=?").bind(tid,tid));stmts.push(env.DB.prepare("DELETE FROM users WHERE id=? AND role='TEACHER'").bind(tid));stmts.push(env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,old_values) VALUES(?,?,?,?,?)").bind(u.id,"TEACHER_PERMANENTLY_DELETED","user",tid,JSON.stringify(t)));await env.DB.batch(stmts);return out({ok:true})}
    const tea=p.match(/^\/api\/teachers\/([^/]+)$/);if(u.role==="SECTION_HEAD"&&tea&&req.method==="PUT"){const tid=decodeURIComponent(tea[1]),b=await json(req);if(b.password&&b.password.length<10)return out({error:"password_min_10"},400);const ph=b.password?await hashPassword(b.password):null;await env.DB.prepare("UPDATE users SET full_name=COALESCE(?,full_name),is_active=COALESCE(?,is_active),password_hash=COALESCE(?,password_hash),updated_at=CURRENT_TIMESTAMP WHERE id=? AND role='TEACHER'").bind(b.full_name??null,b.is_active===undefined?null:(b.is_active?1:0),ph,tid).run();if(Array.isArray(b.class_ids)){await env.DB.prepare("UPDATE teacher_class_assignments SET is_active=0 WHERE teacher_id=?").bind(tid).run();for(const cid of b.class_ids)await env.DB.prepare("INSERT INTO teacher_class_assignments(teacher_id,class_id,assigned_by,is_active) VALUES(?,?,?,1) ON CONFLICT(teacher_id,class_id) DO UPDATE SET is_active=1,assigned_by=excluded.assigned_by").bind(tid,cid,u.id).run()}if(b.class_teacher_id!==undefined){await env.DB.prepare("DELETE FROM class_teacher_assignments WHERE teacher_id=?").bind(tid).run();if(b.class_teacher_id){await env.DB.prepare("DELETE FROM class_teacher_assignments WHERE class_id=?").bind(b.class_teacher_id).run();await env.DB.prepare("INSERT INTO class_teacher_assignments(class_id,teacher_id,assigned_by) VALUES(?,?,?)").bind(b.class_teacher_id,tid,u.id).run();await env.DB.prepare("INSERT INTO teacher_class_assignments(teacher_id,class_id,assigned_by,is_active) VALUES(?,?,?,1) ON CONFLICT(teacher_id,class_id) DO UPDATE SET is_active=1,assigned_by=excluded.assigned_by").bind(tid,b.class_teacher_id,u.id).run()}}await env.DB.prepare("DELETE FROM sessions WHERE user_id=? AND ?=0").bind(tid,b.is_active===false?0:1).run();await env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,new_values) VALUES(?,?,?,?,?)").bind(u.id,"TEACHER_UPDATED","user",tid,JSON.stringify({full_name:b.full_name??null,is_active:b.is_active??null,class_ids:b.class_ids??null,class_teacher_id:b.class_teacher_id??null,password_reset:!!b.password})).run();return out({ok:true})}
    if(p==="/api/history"&&req.method==="GET"){const cid=url.searchParams.get("class_id"),from=url.searchParams.get("from")||"0000-01-01",to=url.searchParams.get("to")||"9999-12-31";let q="SELECT s.id session_id,s.class_id,c.display_name,s.attendance_date,s.submitted_at,u.full_name submitted_by,COUNT(r.id) total,SUM(r.status='PRESENT') present,SUM(r.status='ABSENT') absent,SUM(r.status='LATE') late FROM attendance_sessions s JOIN classes c ON c.id=s.class_id JOIN users u ON u.id=s.submitted_by LEFT JOIN attendance_records r ON r.session_id=s.id WHERE s.attendance_date BETWEEN ? AND ?";const binds=[from,to];if(cid){if(!await canClass(env,u,cid))return out({error:"forbidden"},403);q+=" AND s.class_id=?";binds.push(cid)}else if(u.role!=="SECTION_HEAD")return out({error:"class_id_required"},400);q+=" GROUP BY s.id ORDER BY s.attendance_date DESC,s.submitted_at DESC LIMIT 500";const rr=await env.DB.prepare(q).bind(...binds).all();return out({sessions:rr.results})}
    const ses=p.match(/^\/api\/attendance\/([^/]+)$/);if(ses&&req.method==="GET"){const sid=decodeURIComponent(ses[1]);const s=await env.DB.prepare("SELECT s.*,c.display_name FROM attendance_sessions s JOIN classes c ON c.id=s.class_id WHERE s.id=?").bind(sid).first();if(!s)return out({error:"not_found"},404);if(!await canClass(env,u,s.class_id))return out({error:"forbidden"},403);const rr=await env.DB.prepare("SELECT r.id record_id,r.student_id,st.admission_number,st.full_name,r.status FROM attendance_records r JOIN students st ON st.id=r.student_id WHERE r.session_id=? ORDER BY st.full_name").bind(sid).all();return out({session:s,records:rr.results})}
    const rec=p.match(/^\/api\/attendance\/records\/([^/]+)$/);if(rec&&req.method==="PUT"){const rid=decodeURIComponent(rec[1]),b=await json(req);if(!["PRESENT","ABSENT"].includes(b?.status)||!b?.reason)return out({error:"status_and_reason_required"},400);const old=await env.DB.prepare("SELECT r.*,s.class_id FROM attendance_records r JOIN attendance_sessions s ON s.id=r.session_id WHERE r.id=?").bind(rid).first();if(!old)return out({error:"not_found"},404);if(u.role!=="SECTION_HEAD"&&!await canClass(env,u,old.class_id))return out({error:"forbidden"},403);if(old.status!==b.status){await env.DB.batch([env.DB.prepare("UPDATE attendance_records SET status=?,marked_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(b.status,u.id,rid),env.DB.prepare("INSERT INTO attendance_changes(id,attendance_record_id,old_status,new_status,changed_by,reason) VALUES(?,?,?,?,?,?)").bind(id(),rid,old.status,b.status,u.id,b.reason),env.DB.prepare("INSERT INTO audit_logs(user_id,action,target_type,target_id,old_values,new_values) VALUES(?,?,?,?,?,?)").bind(u.id,"ATTENDANCE_CORRECTED","attendance_record",rid,JSON.stringify({status:old.status}),JSON.stringify({status:b.status,reason:b.reason}))])}return out({ok:true})}
    if(u.role==="SECTION_HEAD"&&p==="/api/reports"&&req.method==="GET"){const from=url.searchParams.get("from")||"0000-01-01",to=url.searchParams.get("to")||"9999-12-31",cid=url.searchParams.get("class_id");const schoolDays=await env.DB.prepare("SELECT COUNT(DISTINCT attendance_date) total_days FROM attendance_sessions WHERE attendance_date BETWEEN ? AND ?").bind(from,to).first();const totalDays=Number(schoolDays?.total_days||0);let q="SELECT st.id student_id,st.admission_number,st.full_name,c.display_name,COUNT(r.id) recorded_days,SUM(r.status='PRESENT') present,SUM(r.status='ABSENT') absent,SUM(r.status='LATE') late FROM attendance_records r JOIN attendance_sessions s ON s.id=r.session_id JOIN students st ON st.id=r.student_id JOIN classes c ON c.id=s.class_id WHERE s.attendance_date BETWEEN ? AND ?";const bs=[from,to];if(cid){q+=" AND s.class_id=?";bs.push(cid)}q+=" GROUP BY st.id,c.display_name ORDER BY c.display_name,st.full_name";const rr=await env.DB.prepare(q).bind(...bs).all();const report=rr.results.map(x=>{const attended=Number(x.present||0)+Number(x.late||0);return {...x,total:totalDays,attendance_percentage:totalDays?Math.round((1000*attended)/totalDays)/10:0}});return out({report,total_days:totalDays})}
    if(u.role==="SECTION_HEAD"&&p==="/api/calendar"&&req.method==="GET"){const rr=await env.DB.prepare("SELECT * FROM school_days ORDER BY day DESC LIMIT 500").all();return out({days:rr.results})}
    if(u.role==="SECTION_HEAD"&&p==="/api/calendar"&&req.method==="POST"){const b=await json(req);if(!/^\d{4}-\d{2}-\d{2}$/.test(b?.day||"")||!["SCHOOL_DAY","WEEKEND","HOLIDAY","SPECIAL_HOLIDAY","SPECIAL_SCHOOL_DAY"].includes(b?.day_type))return out({error:"invalid_request"},400);await env.DB.prepare("INSERT INTO school_days(day,day_type,label,created_by) VALUES(?,?,?,?) ON CONFLICT(day) DO UPDATE SET day_type=excluded.day_type,label=excluded.label,created_by=excluded.created_by").bind(b.day,b.day_type,b.label||null,u.id).run();return out({ok:true})}
    if(u.role==="SECTION_HEAD"&&p==="/api/calendar"&&req.method==="DELETE"){const day=url.searchParams.get("day");await env.DB.prepare("DELETE FROM school_days WHERE day=?").bind(day).run();return out({ok:true})}
    if(u.role==="SECTION_HEAD"&&p==="/api/audit"&&req.method==="GET"){const rr=await env.DB.prepare("SELECT a.*,u.full_name,u.username FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.created_at DESC LIMIT 500").all();return out({logs:rr.results})}
    if(u.role==="SECTION_HEAD"&&p==="/api/settings"&&req.method==="GET"){const rr=await env.DB.prepare("SELECT key,value,updated_at FROM system_settings ORDER BY key").all();return out({settings:Object.fromEntries(rr.results.map(x=>[x.key,x.value]))})}
    if(u.role==="SECTION_HEAD"&&p==="/api/settings"&&req.method==="PUT"){const b=await json(req);for(const [k,v] of Object.entries(b||{})){if(!["attendance_threshold","school_timezone","teacher_correction_allowed"].includes(k))continue;await env.DB.prepare("INSERT INTO system_settings(key,value,updated_by,updated_at) VALUES(?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP").bind(k,String(v),u.id).run()}return out({ok:true})}

    return out({error:"not_found"},404);
  }catch(e){console.error(e);return out({error:"internal_server_error"},500)}
}};