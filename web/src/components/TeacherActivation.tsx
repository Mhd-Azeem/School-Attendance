import {useState,type FormEvent} from 'react'
import {api} from '../lib/api'
export function TeacherActivation({onDone,onCancel}:{onDone:(username:string)=>void;onCancel:()=>void}){
 const [username,setUsername]=useState(''),[code,setCode]=useState(''),[name,setName]=useState(''),[password,setPassword]=useState(''),[confirm,setConfirm]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('')
 async function submit(e:FormEvent){e.preventDefault();setError('');if(password!==confirm){setError('Passwords do not match.');return}setBusy(true);try{const r=await api<{username:string}>('/api/auth/activate-teacher',{method:'POST',body:JSON.stringify({username,code,full_name:name,password}),silentSuccess:true});onDone(r.username)}catch(e){setError(e instanceof Error&&e.message==='invitation_invalid_or_expired'?'Invalid or expired invitation. Ask the Section Head for a new code.':'Could not activate account. Check your details and connection.')}finally{setBusy(false)}}
 return <form onSubmit={submit}><h2>Activate teacher account</h2><p>Use the invitation issued by your Section Head.</p>
 <label><span>Teacher ID</span><input required placeholder="TCH001" autoComplete="username" value={username} onChange={e=>setUsername(e.target.value)} maxLength={12}/></label>
 <label><span>Activation code</span><input required autoComplete="one-time-code" autoCapitalize="none" spellCheck={false} value={code} onChange={e=>setCode(e.target.value)} maxLength={32}/></label>
 <label><span>Full name</span><input required minLength={2} maxLength={100} autoComplete="name" value={name} onChange={e=>setName(e.target.value)}/></label>
 <label><span>Create password</span><input required type="password" minLength={10} maxLength={128} autoComplete="new-password" value={password} onChange={e=>setPassword(e.target.value)}/></label>
 <label><span>Confirm password</span><input required type="password" minLength={10} maxLength={128} autoComplete="new-password" value={confirm} onChange={e=>setConfirm(e.target.value)}/></label>
 {error&&<div className="error" role="alert">{error}</div>}<button className="primary" disabled={busy}>{busy?'Activating…':'Activate account'}</button><button className="secondary" type="button" disabled={busy} onClick={onCancel}>Back to login</button></form>
}
