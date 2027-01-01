const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict'),os=require('node:os'),cp=require('node:child_process');
const root=path.resolve(__dirname,'..'),plugin=root;
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'opencode-cleanup-test-'));
const ui=new Proxy({}, {get:(_,name)=>(...a)=>({type:name,props:typeof a[0]==='object'&&!Array.isArray(a[0])?a[0]:a[1],children:Array.isArray(a[1])?a[1]:[],text:typeof a[0]==='string'?a[0]:undefined})});
const files=Array.from({length:45},(_,i)=>({path:'file-'+String(i).padStart(2,'0')+'.tmp',size:i+1,modified:100,status:['Needs review'],reason:'Possible temporary artifact'}));
const scan={ok:true,root:'test-root',scannedAt:'now',totalFiles:45,totalBytes:120,eligibleBytes:20,candidateCount:45,totalCandidateBytes:120,score:{score:80,complete:true,assessedFiles:45},settings:{mode:'manual',cleanlinessThreshold:80},valueCounts:{},coverage:{excludedPrefixes:[]},largest:[],warnings:[]};
let panel, version=0;const pending=[];
const task={spawn:f=>{pending.push(Promise.resolve().then(f))},defer:f=>{pending.push(Promise.resolve().then(f))}};
const store={Value:(key,initial)=>{let value=initial;return {Get:()=>value,Set:v=>value=v}}};
let failWrites=false,failNodeWrite=false;
const services={Layout:{OpenPanel(){}},I18n:{Date:()=>''},Sessions:{Routed:()=>({directory:'test-root'})},App:{TempDir:()=>temp,WriteDataFileAsync:async()=>failWrites?{ok:false,error:'plugin data quota (64 MiB combined) exceeded'}:{ok:true}},Store:store,Composer:null,Process:{RunAsync:async({program,args})=>{
 if(args[0]==='-e'){if(failNodeWrite)return {error:'spawn node ENOENT'};let r=cp.spawnSync(program,args,{encoding:'utf8'});return {stdout:r.stdout,stderr:r.stderr,code:r.status,error:r.error}}
 let cmd=args[1],offset=Number(args[args.indexOf('--offset')+1]||0),limit=Number(args[args.indexOf('--limit')+1]||12),data=cmd==='scan'?scan:cmd==='status'?{ok:true,runs:[]}:cmd==='inventory'?{ok:true,total:files.length,files:files.slice(offset,offset+limit).map(x=>({...x}))}:cmd==='plan'?{ok:true,planId:'test',token:'test',archiveRoot:'archive',entries:[{relativePath:'file-01.tmp',action:'archive'}]}:{ok:true};return {stdout:JSON.stringify(data)}}}};
const ctx={GetService:n=>services[n],CreateSignal:()=>({Fire(){version++},Version(){return version}}),AddCommand(){},AddPanel:p=>panel=p};
const mod={exports:{}};vm.runInNewContext(fs.readFileSync(path.join(plugin,'init.js'),'utf8'),{module:mod,task,require:n=>n==='@opencode/plugin'?{defineWindow:f=>f}:n==='@opencode/ui'?ui:n==='./helper-sources.js'?require(path.join(plugin,'helper-sources.js')):n==='./helper-packed.js'?require(path.join(plugin,'helper-packed.js')):null});
mod.exports(ctx);const view={Memo:(k,v,f)=>f()};const flatten=x=>!x?[]:[x,...(x.children||[]).flatMap(flatten)];const tree=()=>panel.render(view);const nodes=()=>flatten(tree());
const button=(text,label)=>{const b=nodes().find(x=>x.type==='button'&&(text===null||x.props.text===text)&&(!label||x.props.label===label));assert.ok(b,'Missing button '+text+' '+label);return b};
async function flush(){while(pending.length)await Promise.all(pending.splice(0))}
(async()=>{
 panel.onFocus();await flush();let all=nodes(),tabs=all.find(x=>x.type==='tabs'&&x.props.key==='cleanup-tabs');
 assert.equal(tabs.props.value,'overview');assert.deepEqual(Array.from(tabs.props.items,x=>x.id),['overview','files','similar','archive']);
 assert.ok(all.some(x=>x.text==='Workspace score'));assert.ok(all.some(x=>x.text==='Needs attention'));assert.ok(all.some(x=>x.text==='Possible temporary artifact'));assert.ok(all.some(x=>x.type==='collapsible'&&x.props.title==='Advanced'));
 assert.ok(!all.some(x=>x.text==='file-44.tmp'));button('Load more').props.onPress();await flush();assert.ok(nodes().some(x=>x.text==='file-44.tmp'));
 button('Keep','Keep file-00.tmp').props.onPress();assert.ok(!nodes().some(x=>x.text==='file-00.tmp'));
 button('☐','Select file-01.tmp').props.onPress();button('☐','Select file-02.tmp').props.onPress();
 let t=tree();assert.equal(t.children.length,2,'Selection bar must be a fixed sibling of the scroll area');assert.ok(flatten(t.children[1]).some(x=>x.type==='button'&&x.props.text==='2 selected ▾'));
 button('2 selected ▾').props.onPress();button('Remove','Remove from selection file-02.tmp').props.onPress();assert.ok(nodes().some(x=>x.type==='button'&&x.props.text==='1 selected ▴'));
 button('Archive selected').props.onPress();await flush();assert.ok(nodes().some(x=>x.text==='Confirm file actions (1)'));button('Cancel').props.onPress();
 button('Keep selected').props.onPress();assert.ok(!nodes().some(x=>x.text==='file-01.tmp'));
 files[0].modified=101;panel.onFocus();all=nodes();all.find(x=>x.type==='iconButton'&&x.props.label==='Rescan workspace').props.onPress();await flush();assert.ok(nodes().some(x=>x.text==='file-00.tmp'),'changed kept file returns');assert.ok(!nodes().some(x=>x.text==='file-01.tmp'),'unchanged kept file stays hidden');
 nodes().find(x=>x.type==='tabs').props.onChange({value:'files'});await flush();assert.ok(nodes().some(x=>x.type==='segmented'&&x.props.key==='files-filter'));
 nodes().find(x=>x.type==='tabs').props.onChange({value:'overview'});await flush();
 // Troubleshooting section exists on the overview; the helper starts runtime-written.
 const badges=()=>nodes().filter(x=>x.type==='badge').map(x=>x.props.text);
 const texts=()=>nodes().filter(x=>typeof x.text==='string').map(x=>x.text);
 assert.ok(nodes().some(x=>x.type==='collapsible'&&x.props.title==='Troubleshooting & repair'));
 nodes().find(x=>x.type==='collapsible'&&x.props.title==='Troubleshooting & repair').props.onToggle({open:true});
 assert.ok(badges().includes('Ready'),'runtime write marks the helper ready');
 const activate=()=>{const m={exports:{}};vm.runInNewContext(fs.readFileSync(path.join(plugin,'init.js'),'utf8'),{module:m,task,require:n=>n==='@opencode/plugin'?{defineWindow:f=>f}:n==='@opencode/ui'?ui:n==='./helper-sources.js'?require(path.join(plugin,'helper-sources.js')):n==='./helper-packed.js'?require(path.join(plugin,'helper-packed.js')):null});m.exports(ctx);};
 // Quota refusal: a fresh activation cannot use the runtime write, so the helper
 // falls back to direct Node writes and the scan still succeeds.
 failWrites=true;activate();panel.onFocus();await flush();
 assert.ok(badges().includes('Node fallback'),'quota refusal falls back to direct Node writes');
 assert.ok(nodes().some(x=>x.text==='Workspace score'),'scan succeeds via the Node-written helper');
 assert.ok(fs.existsSync(path.join(temp,'node-helper-0.7.0','scripts','workspace-cleanup.mjs')));
 assert.ok(fs.existsSync(path.join(temp,'node-helper-0.7.0','engine','src','transaction.js')));
 assert.ok(!fs.existsSync(path.join(temp,'node-helper-0.7.0.payload')),'payload is removed after unpacking');
 assert.ok(!texts().some(t=>t.includes('Could not prepare')));
 await button('Repair helper','Repair helper files').props.onPress();await flush();
 assert.ok(badges().includes('Node fallback'));
 // A fresh activation where both write paths fail shows both reasons and a retry.
 failNodeWrite=true;activate();panel.onFocus();await flush();
 assert.ok(badges().includes('Needs repair'));
 assert.ok(texts().some(t=>t.includes('Could not prepare the workspace cleanup helper')&&t.includes('plugin data quota')&&t.includes('spawn node ENOENT')));
 await button('Repair helper','Repair helper files').props.onPress();await flush();
 assert.ok(badges().includes('Needs repair'));
 failWrites=false;failNodeWrite=false;
 console.log('PASS cleanup: overview, load all, per-file/bulk keep, changed files, fixed expandable selection, confirmation, filters, troubleshooting and helper repair');
})().catch(err=>{console.error(err);process.exitCode=1}).finally(()=>fs.rmSync(temp,{recursive:true,force:true}));
