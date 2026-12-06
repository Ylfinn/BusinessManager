'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const sourceArg=process.argv.find(value=>value.startsWith('--source='));
const file=sourceArg?path.resolve(sourceArg.slice(9)):path.join(__dirname,'../src/renderer/app.js');
const source=fs.readFileSync(file,'utf8'),start=source.indexOf('\nfunction createCategoryCascader('),end=source.indexOf('\nfunction closeCategoryCascaders(',start);
assert(start>=0&&end>start);const declaration=source.slice(start,end);
class Element {
 constructor(tag){this.tag=tag;this.children=[];this.dataset={};this._classes=new Set();this.value='';this.textContent='';this.classList={add:(...names)=>names.forEach(name=>this._classes.add(name)),remove:(...names)=>names.forEach(name=>this._classes.delete(name)),contains:name=>this._classes.has(name),toggle:(name,force)=>{const yes=force===undefined?!this._classes.has(name):force;if(yes)this._classes.add(name);else this._classes.delete(name);return yes;}};}
 set className(value){this._classes=new Set(value.split(/\s+/).filter(Boolean));}get className(){return [...this._classes].join(' ');}
 set innerHTML(value){assert.equal(value,'');this.children=[];}append(...children){this.children.push(...children);}appendChild(child){this.children.push(child);return child;}
 setAttribute(){}addEventListener(){}
}
const nodes=[],categories=Array.from({length:500},(_,index)=>({id:index+1,name:'Category '+(index+1)}));
const context={document:{createElement(tag){const node=new Element(tag);nodes.push(node);return node;},querySelectorAll(){return nodes.filter(node=>node.classList.contains('category-cascader-panel'));}},
 categoryPath:id=>id?'Category '+id:'',categoryTrail:id=>id===600?[categories[0],{id:600,name:'Child'}]:id?[categories[id-1]]:[],categoryById:id=>categories[id-1],
 categoryChildren:id=>id===0?categories:id===1?[{id:600,name:'Child'}]:[],categoryHasChildren:id=>id===1,Number,Set};
vm.createContext(context);vm.runInContext(declaration,context,{filename:file});
const click={preventDefault(){},stopPropagation(){}};
let calls=0,visible=new Set([1,2]),selected=[];
const root=context.createCategoryCascader({visibleCategoryIds(){calls++;return visible;},onChange:value=>selected.push(value)});
const [hidden,trigger,panel]=root.children;
trigger.onclick(click);assert.equal(calls,1,'Compute the selectable catalog once per rendered menu, even with 500 categories');
assert.deepEqual(panel.children[0].children.map(button=>Number(button.dataset.value)),[1,2]);
visible=new Set([2,3]);trigger.onclick(click);trigger.onclick(click);
assert.equal(calls,3);assert.deepEqual(panel.children[0].children.map(button=>Number(button.dataset.value)),[2,3],'Reopening uses the current source-order catalog');
panel.children[0].children[0].onclick(click);assert.equal(hidden.value,'2');assert.deepEqual(selected,[2]);assert(panel.classList.contains('hidden'));
visible=new Set();trigger.onclick(click);assert.equal(panel.children.length,0,'An empty allowed set must not expose the catalog');
const unrestricted=context.createCategoryCascader({visibleCategoryIds:null});unrestricted.children[1].onclick(click);assert.equal(unrestricted.children[2].children[0].children.length,500);
calls=0;visible=new Set([1,600]);const nested=context.createCategoryCascader({value:600,visibleCategoryIds(){calls++;return visible;}});nested.children[1].onclick(click);
assert.equal(calls,1,'A multi-column menu shares one source-order catalog snapshot');assert.equal(nested.children[2].children.length,2);
console.log(JSON.stringify({passed:true,cases:['bounded-catalog-computation','fresh-reopen-filter','leaf-selection','empty-scope','unrestricted-catalog','nested-column-snapshot'],categories:500}));
