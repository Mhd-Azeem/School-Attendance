import {useEffect,useState,type FormEvent} from 'react'
import {api} from '../lib/api'
type Invitation={username:string;status:'PENDING'|'EXPIRED'|'REVOKED'|'ACTIVATED';expires_at:string;full_name:string|null}
type Slip={username:string;code:string;expires_at:string}
const expiry=(s:string)=>new Date(s.includes('T')?s:s.replace(' ','T')+'Z').toLocaleString()
export function TeacherInvitations({onRefresh}:{onRefresh:()=>void}){
 const [count,setCount]=useState('10'),[rows,setRows]=useState<Invitation[]>([]),[slips,setSlips]=useState<Slip[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('')
 async function load(){try{const r=await api<{invitations:Invitation[]}>('/api/teacher-invitations');setRows(r.invitations)}catch{setError('Could not load invitations. Check that the new backend and migration are deployed.')}}
 useEffect(()=>{void load()},[])
 async function generate(e:FormEvent){
  e.preventDefault();setBusy(true);setError('');setNotice('')
  try{const r=await api<{invitations:Slip[]}>('/api/teacher-invitations',{method:'POST',body:JSON.stringify({count:Number(count)}),silentSuccess:true});setSlips(r.invitations);setNotice(r.invitations.length+' invitations generated. Share each code privately.');await load()}catch(e){setError(e instanceof Error?e.message:'Could not generate invitations.')}finally{setBusy(false)}
 }
 async function action(username:string,action:'regenerate'|'revoke'){
  if(!window.confirm(action==='regenerate'?'Replace the old activation code for '+username+'?':'Permanently revoke invitation '+username+'?'))return
  setBusy(true);setError('');setNotice('')
  try{const r=await api<Slip>('/api/teacher-invitations/'+encodeURIComponent(username)+'/'+action,{method:'POST',silentSuccess:true});setSlips(old=>action==='regenerate'?[...old.filter(x=>x.username!==username),r]:old.filter(x=>x.username!==username));setNotice(action==='regenerate'?'New code generated. The previous code is invalid.':'Invitation revoked.');await load()}catch(e){setError(e instanceof Error?e.message:'Could not update invitation.')}finally{setBusy(false)}
 }
 const slipText=(s:Slip)=>'School Attendance teacher invitation\nTeacher ID: '+s.username+'\nActivation code: '+s.code+'\nExpires: '+expiry(s.expires_at)+'\nOpen the app, select Activate teacher account and create your own password.'
 async function copy(s:Slip){try{await navigator.clipboard.writeText(slipText(s));setNotice('Copied '+s.username+'. Share privately.')}catch{setNotice('Clipboard unavailable. Select and copy the invitation text manually.')}}
 return <details className="teacher-form"><summary><strong>Bulk Teacher Registration</strong> · TCH001, TCH002…</summary>
  <p>Generate up to 100 sequential teacher IDs at a time. Teachers activate their accounts and set passwords. Assign classes after activation.</p>
  <form onSubmit={generate}><label>Number of invitations<input type="number" min={1} max={100} step={1} required value={count} onChange={e=>setCount(e.target.value)}/></label><button className="primary" disabled={busy}>Generate invitations</button></form>
  {error&&<div className="error" role="alert">{error}</div>}{notice&&<div className="notice" role="status">{notice}</div>}
  {!!slips.length&&<section><h3>New invitation codes</h3><p>Codes are shown only here until you leave or clear the page. Do not share them in a public group. Each expires in 24 hours.</p>{slips.map(s=><article key={s.username}><label>{s.username}<textarea readOnly rows={5} value={slipText(s)} onFocus={e=>e.target.select()}/></label><button type="button" className="secondary" onClick={()=>void copy(s)}>Copy invitation</button></article>)}<button type="button" className="secondary" onClick={()=>setSlips([])}>Clear displayed codes</button></section>}
  <h3>Invitation history (latest 500)</h3><button type="button" className="secondary" disabled={busy} onClick={()=>{void load();onRefresh()}}>Refresh invitations and teachers</button>
  <section className="teacher-list">{rows.map(r=><article key={r.username}><div><strong>{r.username}</strong><small>{r.full_name||'Not registered'} · {r.status}</small><small>Expires: {expiry(r.expires_at)}</small></div>{(r.status==='PENDING'||r.status==='EXPIRED')&&<div><button type="button" className="secondary" disabled={busy} onClick={()=>void action(r.username,'regenerate')}>Regenerate</button><button type="button" className="secondary" disabled={busy} onClick={()=>void action(r.username,'revoke')}>Revoke</button></div>}</article>)}</section>
 </details>
}
