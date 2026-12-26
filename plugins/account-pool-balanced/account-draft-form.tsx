import React from 'react';
import {Input} from './ui/components/ui/input';
import {useCopy} from './use-copy';
export function AccountDraftForm({email,label,onEmail,onLabel}:{email:string;label:string;onEmail:(value:string)=>void;onLabel:(value:string)=>void}){
 const t=useCopy().draft;
 return <div className="space-y-3">
  <label className="block text-sm">{t.name}<Input aria-label={t.nameAria} value={label} maxLength={120} onChange={e=>onLabel(e.target.value)}/></label>
  <label className="block text-sm">{t.email}<Input aria-label={t.emailAria} type="email" value={email} onChange={e=>onEmail(e.target.value)}/></label>
  <p className="text-sm text-muted-foreground">{t.help}</p>
 </div>;
}
