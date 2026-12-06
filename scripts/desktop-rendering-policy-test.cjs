'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const policy = require('../src/shared/desktop-rendering');
const source = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
const start = source.indexOf('if (require("./shared/desktop-rendering")');
assert(start >= 0, 'Main process must apply the shared rendering policy before startup');
const code = source.slice(start, source.indexOf('function configureStableUserDataPath()', start));
for (const platform of ['win32', 'linux', 'darwin']) for (const flag of [undefined, '0', '1']) {
  const calls = [], switches = [], expected = platform === 'win32' || flag === '1';
  assert.equal(policy.useSoftwareRendering(platform, flag), expected);
  vm.runInNewContext(code, {
    process: { platform, env: { BUSINESS_MANAGER_DISABLE_GPU: flag } },
    require(name) { assert.equal(name, './shared/desktop-rendering'); return policy; },
    app: { disableHardwareAcceleration() { calls.push('software'); }, commandLine: { appendSwitch(name) { switches.push(name); } } }
  });
  assert.equal(calls.length, expected ? 1 : 0, 'Actual main-process startup uses the shared policy');
  assert.equal(switches.length, flag === '1' ? 4 : 0, 'Diagnostic switches remain explicitly opt-in');
}
const displayStart = source.indexOf('function displayMetricsForWindow(');
const displayCode = source.slice(displayStart, source.indexOf('function bindWindowDisplayMetrics(', displayStart));
const defaultDisplay = {id:1,scaleFactor:1.25,bounds:{x:0,y:0,width:1280,height:720},workArea:{x:0,y:0,width:1280,height:672}};
for (const platform of ['win32','linux','darwin']) for (const flag of [undefined,'0','1']) {
  const context = {process:{platform,env:{BUSINESS_MANAGER_DISABLE_GPU:flag}},screen:{getPrimaryDisplay:()=>defaultDisplay,getDisplayMatching:()=>defaultDisplay},require(name){assert.equal(name,'./shared/desktop-rendering');return policy;}};
  vm.createContext(context);vm.runInContext(displayCode,context);
  const metrics=context.displayMetricsForWindow(null);
  assert.equal(metrics.softwareRendering,policy.useSoftwareRendering(platform,flag),'Native display payload must carry the actual startup rendering policy');
  assert.equal(metrics.scaleFactor,1.25);assert.equal(metrics.physicalSize.width,1600);
}
const renderer=fs.readFileSync(path.join(__dirname,'../src/renderer/app.js'),'utf8'),adaptationStart=renderer.indexOf('function applyDisplayAdaptation(');
const adaptation=renderer.slice(adaptationStart,renderer.indexOf('function setDisplayPreference(',adaptationStart));
const root={dataset:{},style:{setProperty(){}}},state={displayMetrics:null},adaptationContext={state,document:{documentElement:root},window:{devicePixelRatio:1},resolveDisplayLayoutProfile:()=> 'standard',resolveDisplayDensity:()=> 'comfortable',updateDisplayPreferenceMenuState(){},scheduleMobileIslandTopSync(){},scheduleRowActionRailSync(){},scheduleGoodsMaintainCategoryWidthSync(){},scheduleGoodsMaintainControlWidthSync(){}};
vm.createContext(adaptationContext);vm.runInContext(adaptation,adaptationContext);
for(const [metrics,expected] of [[{softwareRendering:true},'software'],[{scaleFactor:2},'software'],[{softwareRendering:false},'default'],[{scaleFactor:1},'default'],[{softwareRendering:true},'software']]) {adaptationContext.applyDisplayAdaptation(metrics);assert.equal(root.dataset.renderingProfile,expected,'Geometry-only updates must preserve the trusted rendering mode');}
console.log('DESKTOP_RENDERING_POLICY_PASS (9 startup configurations)');
