// Reproduce the browser demo's two custom synthetic scenarios.
'use strict';
const H=require('./handover-core 2.js');
function create(options={}) {
 const custom=Object.assign({count:3,duration:3,target:'wifi'},options.outages);
 const wifiCount=options.wifiCount===undefined?2:options.wifiCount;
 const wifiStrengths=options.wifiStrengths||[-50,-72,-78,-82,-85];
 if(!Number.isInteger(wifiCount)||wifiCount<1||wifiCount>5)throw Error('wifiCount must be 1–5');
 if(wifiStrengths.length<wifiCount||wifiStrengths.slice(0,wifiCount).some(x=>!Number.isFinite(x)||x< -90||x> -40))throw Error('Supply one strength from -90 to -40 dBm per Wi-Fi network');
 if(!Number.isInteger(custom.count)||custom.count<0||custom.count>6||!Number.isInteger(custom.duration)||custom.duration<1||custom.duration>5||!['wifi','both'].includes(custom.target))throw Error('Invalid outage settings');
function controlledScenario(){var n=custom.count,d=custom.duration;return {id:'controlled',name:'Repeated connection failures',T:60,desc:'New synthetic stress test: '+n+' scheduled outages, '+d+' seconds each, on '+(custom.target==='both'?'both connections':'Wi-Fi')+'. Outages start evenly between 8 and 48 seconds. Recovery between outages is part of the input, not a prediction.',model:function(t){var down=false;for(var i=0;i<n;i++){var start=n===1?18:8+i*40/(n-1);if(t>=start&&t<start+d)down=true;}return [{s:0.15,down:down},{s:0.28,down:custom.target==='both'&&down}];}};}
function multiTrace(seedN,params){
    var source={id:'multiwifi',T:60,model:t=>[{s:0.15,down:false},{s:0.28,down:false}]};
    var base=H.generateTrace(source,seedN,params.dt),paths=[],rows=base.samples.map(row=>[]);
    for(var i=0;i<wifiCount;i++){
      paths.push({id:'wifi_'+(i+1),label:'Wi-Fi '+(i+1)});
      var initial=wifiStrengths[i],peak=i*45/Math.max(1,wifiCount-1);
      for(var k=0;k<rows.length;k++){var t=base.samples[k][0].t/1000;
        var signal=Math.max(-95,Math.min(-40,initial+0.75*(Math.abs(peak)-Math.abs(t-peak))));
        var stress=Math.max(0,Math.min(1.2,(-45-signal)/40));
        rows[k].push({t:base.samples[k][0].t,rssi:signal,rtt:12+220*stress*stress,jit:3+55*stress*stress,loss:0.1+6*Math.pow(stress,2.5),bw:120*Math.pow(Math.max(0,1-stress),1.3),up:signal>-90});
      }
    }
    paths.push({id:'5g_1',label:'Mobile 5G'});rows.forEach((row,k)=>row.push(base.samples[k][1]));
    return Object.assign({},base,{paths:paths,samples:rows,startPath:0});
  }
 const scenarios=H.SCENARIOS.concat([controlledScenario(),{id:'multiwifi',name:'Custom multi-Wi-Fi coverage',T:60}]);
 function run(id,seed=1,params=H.DEFAULTS){const P=Object.assign({},H.DEFAULTS,params,{seed});const sc=scenarios.find(s=>s.id===id);if(!sc)throw Error('Unknown scenario: '+id);return id==='multiwifi'?H.runTrace(multiTrace(seed,P),P):H.runScenario(sc,seed,P);}
 return {scenarios,run};
}
module.exports={create};
