import {useEffect,useState,type FormEvent} from 'react'
import {Link} from 'react-router-dom'
import {api} from '../lib/api'
type Status='ACTIVE'|'DISABLED'|'PENDING'|'EXPIRED'|'REVOKED'|'DELETED'
type Row={record_id:string;username:string|null;full_name:string|null;status:Status;classes:string|null;class_teacher:string|null}
const statuses:Record<Status,string>={ACTIVE:'Active',DISABLED:'Disabled',PENDING:'Pending activation',EXPIRED:'Invitation expired',REVOKED:'Revoked',DELETED:'Account deleted'}
export function TeacherDirectory(){
 const [open,setOpen]=useState(false),[search,setSearch]=useState(''),[query,setQuery]=useState(''),[status,setStatus]=useState('ALL'),[page,setPage]=useState(0),[rows,setRows]=useState<Row[]>([]),[more,setMore]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[refresh,setRefresh]=useState(0)
 useEffect(()=>{
  if(!open)return
  let current=true
  setBusy(true);setError('');setRows([]);setMore(false)
  const params=new URLSearchParams({q:query,status,offset:String(page*100)})
  api<{teachers:Row[];has_more:boolean}>('/api/teacher-invitations/directory?'+params.toString()).then(result=>{if(current){setRows(result.teachers);setMore(result.has_more)}}).catch(()=>{if(current)setError('Could not load Teacher ID Directory. Check your connection and backend deployment.')}).finally(()=>{if(current)setBusy(false)})
  return()=>{current=false}
 },[open,query,status,page,refresh])
 function submit(e:FormEvent){e.preventDefault();setPage(0);setQuery(search.trim());setRefresh(n=>n+1)}
 return <details className="settings-form settings-accordion" onToggle={e=>setOpen(e.currentTarget.open)}>
  <summary className="settings-summary"><strong>Teacher ID Directory</strong><span>Teacher usernames, names, class access and account status</span></summary>
  <div className="settings-accordion-content">
   <p>Automatically synchronized with registered teacher accounts and generated invitations. Edit names, permissions and account status in Teachers Management.</p>
   <form onSubmit={submit}><label>Search by teacher ID or name<input value={search} onChange={e=>setSearch(e.target.value)} placeholder="e.g. TCH001 or Ahmed" maxLength={100}/></label><button className="secondary" type="submit">Search</button></form>
   <label>Account status<select value={status} onChange={e=>{setStatus(e.target.value);setPage(0)}}><option value="ALL">All accounts and invitations</option>{Object.entries(statuses).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></label>
   <button className="secondary" type="button" disabled={busy} onClick={()=>setRefresh(n=>n+1)}>Refresh directory</button>
   {error&&<div className="error" role="alert">{error}</div>}
   {busy?<p role="status">Loading directory…</p>:!error&&<><p>{rows.length?String(page*100+1)+'–'+String(page*100+rows.length)+' teacher records':'No matching records.'}</p>
   <section className="teacher-list">{rows.map(row=><article key={row.record_id}><div><strong>{row.username||'No username'} — {row.full_name||'Not registered'}</strong><small>{row.class_teacher?'Class Teacher · '+row.class_teacher:'No class teacher assignment'}</small><small>Access: {row.classes||'No classes'}</small></div><span className={row.status==='ACTIVE'?'status-pill active':'status-pill waiting'}>{statuses[row.status]}</span></article>)}</section>
   <div className="teacher-edit-actions"><button className="secondary" type="button" disabled={page===0} onClick={()=>setPage(n=>n-1)}>Previous</button><button className="secondary" type="button" disabled={!more} onClick={()=>setPage(n=>n+1)}>Next</button></div></>}
   <Link className="primary" to="/teachers">Open Teachers Management</Link>
  </div>
 </details>
}
