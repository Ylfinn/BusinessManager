'use strict';
// Structural DOM and controlled API promises. The complete AI UI module runs;
// this is not browser, native-dialog, provider-network, or layout evidence.
const fs=require('node:fs'),vm=require('node:vm'),crypto=require('node:crypto'),reviewDom=require('./renderer-review-dom.cjs');
module.exports=function aiReviewRuntime(sourcePath){
  const bytes=fs.readFileSync(sourcePath),source=bytes.toString('utf8'),marker='  window.AICenter = { mount, unmount };';
  if(source.split(marker).length!==2)throw new Error('Expected unique AICenter public boundary');
  const dom=reviewDom(),effects={dialogs:[],deletes:[],confirms:[],removes:[]},timers=new Map(),hooks={
    history:async()=>[],preview:async({id})=>({name:'attachment '+id,text:'current attachment text'}),
    confirm:async()=>true,delete:async()=>true};
  const baseQuery=dom.Element.prototype.querySelector;
  dom.Element.prototype.querySelector=function(selector){
    const found=this.querySelectorAll(selector)[0];if(found)return found;
    // Do not materialize nonexistent template targets. AICenter probes optional
    // controls before the chat view has been built.
    const id=selector.match(/#([\w-]+)/)?.[1],cls=selector.match(/\.([\w-]+)/)?.[1];
    const declared=node=>id?new RegExp('\\bid=["\']'+id+'["\']').test(node._html)
      :cls?[...node._html.matchAll(/\bclass=["']([^"']*)["']/g)].some(match=>match[1].split(/\s+/).includes(cls))
      :Boolean(node._html);
    const ownerOf=node=>{if(declared(node))return node;for(const child of node.children){const owner=ownerOf(child);if(owner)return owner;}return null;};
    const owner=ownerOf(this);return owner?baseQuery.call(owner,selector):null;
  };
  dom.Element.prototype.showModal=function(){this.open=true;effects.dialogs.push(this);};
  dom.Element.prototype.close=function(){this.open=false;this.dispatchEvent({type:'close'});};
  function storage(){const items=new Map();return{get length(){return items.size;},key:i=>[...items.keys()][i]??null,getItem:k=>items.get(k)??null,setItem:(k,v)=>items.set(k,String(v)),removeItem:k=>items.delete(k)};}
  const localStorage=storage(),sessionStorage=storage();
  const client={getChatHistory:arg=>hooks.history(arg),listModels:async()=>[],getRoutes:async()=>[],getCatalog:async()=>({providers:[],models:[]}),listProviders:async()=>[],
    previewAttachment:arg=>hooks.preview(arg),deleteChat:arg=>{effects.deletes.push(arg);return hooks.delete(arg);},updateChat:async()=>true,
    removeAttachment:async arg=>{effects.removes.push(arg);},onStreamEvent:()=>()=>{},cancelChat:async()=>{},
    previewDataPermission:async()=>({modelUniqueId:'mock',providerId:'mock',providerName:'Mock provider',effective:'none',canAuthorizeDetail:false,reasons:[]})};
  const window={desktopAPI:{ai:client},localStorage,sessionStorage,appConfirm:(message,options)=>{effects.confirms.push({message,options});return hooks.confirm(message,options);},
    createSmartSelect:options=>{const node=dom.document.createElement('div');node.className='smart-select';node.value=options.value||'';node.__setSmartOptions=rows=>{node.options=rows;};return node;},
    disposeSmartControls(){},BusinessTutorial:{mount:target=>target.replaceChildren()}};
  const context={window,localStorage,sessionStorage,document:dom.document,crypto,console,URL,URLSearchParams,
    navigator:{clipboard:{writeText:async()=>{throw new Error('Clipboard is outside this test');}}},
    setTimeout:fn=>{const id=timers.size+1;timers.set(id,fn);return id;},clearTimeout:id=>timers.delete(id),requestAnimationFrame:fn=>fn()};
  window.setTimeout=context.setTimeout;window.clearTimeout=context.clearTimeout;window.setInterval=context.setTimeout;window.clearInterval=context.clearTimeout;
  vm.createContext(context);vm.runInContext(source.replace(marker,marker+'\n  window.__aiReview = {runtime, currentView, newView, refreshAttachmentList, renderConversationList, openConversation, switchTab};'),context,{filename:sourcePath,timeout:5000});
  const api=window.__aiReview;
  async function mount(actorKey){const root=dom.document.createElement('section');dom.document.body.append(root);await window.AICenter.mount(root,{actorKey,canConfigure:false,canRestock:false,canDocuments:false});await Promise.resolve();return root;}
  function notice(){return api.runtime.root?.querySelector('.ai-inline-notice');}
  function previewButton(){api.currentView().attachments=[{id:'file-A',name:'File A',status:'parsed'}];api.refreshAttachmentList();return api.runtime.root.querySelector('.ai-attachment-preview');}
  function deleteButton(){api.runtime.conversations=[{id:'chat-A',title:'Chat A',updatedAt:'2026-10-15T00:00:00Z'}];api.renderConversationList();return api.runtime.root.querySelectorAll('button').find(node=>node.textContent==='删除');}
  return{api,window,dom,effects,hooks,mount,notice,previewButton,deleteButton,sourcePath,sourceSha256:crypto.createHash('sha256').update(bytes).digest('hex')};
};
