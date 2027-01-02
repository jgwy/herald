import {createPortal} from 'react-dom';
import {useState} from 'react';
import {Languages} from 'lucide-react';
import {getLanguage,isLocale,selectLanguage,t,useLanguage,type Locale} from '../i18n';
import {request} from '../api';
import {Button, Dialog, Field, Select} from './ui';
import {useApp} from '../context';
import type {Space} from '../types';

function Options({automatic}:{automatic:string}) {
  return <>
    <option value="">{automatic}</option>
    <option value="en" lang="en">English</option>
    <option value="zh-CN" lang="zh-CN">简体中文</option>
    <option value="zh-HK" lang="zh-HK">繁體中文（香港）</option>
    <option value="zh-TW" lang="zh-TW">正體中文（台灣）</option>
  </>;
}
const value = (s:string):Locale|null => isLocale(s) ? s : null;

export function LanguagePicker({account=false}:{account?:boolean}) {
  const language=useLanguage();
  const [open,setOpen]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const label=t('Language','语言');
  if (!account) return <label className="language-picker">
    <Languages size={16} aria-hidden="true"/>
    <Select aria-label={label} value={language.preference||''} onChange={e=>selectLanguage(value(e.target.value))}>
      <Options automatic={t('Browser language','跟随浏览器')}/>
    </Select>
  </label>;
  return <>
    <button className="nav-item" type="button" aria-label={label} title={label} onClick={()=>{setError('');setOpen(true);}}>
      <Languages size={17}/><span>{label}</span>
    </button>
    {open && createPortal(<Dialog title={label} onClose={()=>setOpen(false)}>
      <form className="form" onSubmit={async e=>{
        e.preventDefault();
        const data=new FormData(e.currentTarget);
        const locale=value(String(data.get('locale'))),replyLocale=value(String(data.get('replyLocale')));
        setBusy(true);setError('');
        try {
          await request('/me/locale','PUT',{locale,replyLocale});
          if (getLanguage().userId===language.userId) selectLanguage(locale,replyLocale);
          setOpen(false);
        }catch (error:any){setError(error.message);}finally{setBusy(false);}
      }}>
        <Field label={t('Interface and personal notifications','界面和个人通知')} hint={t('Saved for your account on all devices.','在你的所有设备上对当前账号生效。')}>
          <Select name="locale" defaultValue={language.preference||''}><Options automatic={t('Browser language','跟随浏览器')}/></Select>
        </Field>
        <Field label={t('Preferred reply language','偏好的回复语言')} hint={t('A conversation can override this preference.','对话可以单独指定回复语言。')}>
          <Select name="replyLocale" defaultValue={language.replyLocale||''}><Options automatic={t('Automatic','自动')}/></Select>
        </Field>
        {error && <p role="alert">{error}</p>}
        <div className="button-row end">
          <Button variant="ghost" type="button" onClick={()=>setOpen(false)}>{t('Cancel','取消')}</Button>
          <Button type="submit" busy={busy}>{t('Save','保存')}</Button>
        </div>
      </form>
    </Dialog>,document.body)}
  </>;
}

export function SpaceLanguage({space}:{space:Space}) {
  const {state,run}=useApp();
  const [busy,setBusy]=useState(false);
  const actor=state.actor;
  if (space.kind!=='company' || !actor || !['owner','admin'].includes(actor.role) || !actor.writableSpaces.includes(space.id)) return null;
  return <label className="language-picker workspace-language">
    <Languages size={16} aria-hidden="true"/>{t('Workspace language','工作空间语言')}
    <Select value={space.locale||''} disabled={busy} onChange={async e=>{
      const locale=value(e.target.value);
      setBusy(true);
      try {await run(()=>request('/spaces/'+encodeURIComponent(space.id)+'/locale','PATCH',{locale}),t('Workspace language updated','工作空间语言已更新'));}
      finally {setBusy(false);}
    }}><Options automatic={t('Instance default','跟随实例')}/></Select>
  </label>;
}
