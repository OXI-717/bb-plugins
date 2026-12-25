import React from 'react';
import {Input} from './ui/components/ui/input';
export function AccountDraftForm({email,label,onEmail,onLabel}:{email?:string;label:string;/** Absent for an account whose address only its own client knows. */onEmail?:(value:string)=>void;onLabel:(value:string)=>void}){
 return <div className="space-y-3">
  <label className="block text-sm">Имя<Input aria-label="Имя нового аккаунта" value={label} maxLength={120} onChange={e=>onLabel(e.target.value)}/></label>
  {onEmail&&<label className="block text-sm">Почта<Input aria-label="Почта нового аккаунта" type="email" value={email??''} onChange={e=>onEmail(e.target.value)}/></label>}
  <p className="text-sm text-muted-foreground">Аккаунт будет выключен до авторизации. Настройте выход и проекты перед входом, а после входа включите его вручную.</p>
 </div>;
}
