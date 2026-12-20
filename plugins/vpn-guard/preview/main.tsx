import {createRoot} from 'react-dom/client';
import {GuardPage} from '../app.js';
import {copy} from '../copy.js';

const params=new URLSearchParams(location.search);
const language=params.get('lang')==='en'?'en':'ru';
localStorage.setItem('vpn-guard-language',language);
Object.assign(window,{previewCopy:copy[language]});
document.documentElement.dataset.theme=params.get('theme')==='dark'?'dark':'light';
const width=Number(params.get('pane'));
if(width>=280&&width<=1600)document.body.style.maxWidth=`${width}px`;
function ThrowCanary():never {throw new Error('UI smoke canary');}
const scenario=params.get('scenario');
createRoot(document.getElementById('root')!).render(<>
  {scenario==='__canary_throw'&&<ThrowCanary/>}
  {scenario==='__canary_overflow'&&<div style={{width:2000,height:1}}/>}
  {scenario?.startsWith('__canary_')
    ? <main lang={language}><h1>{copy[language].title}</h1></main>
    : <GuardPage/>}
</>);
