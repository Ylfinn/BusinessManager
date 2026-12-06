'use strict';
const { parentPort, workerData } = require('node:worker_threads');
try { parentPort.postMessage({ ok:true, evidence:require('./money-replacement-validation').readEvidence(workerData.file) }); }
catch (error) { parentPort.postMessage({ ok:false, error:{ code:error.code, message:error.message } }); }
