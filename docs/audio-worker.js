'use strict';
importScripts('./audio-tools.js'+self.location.search);
self.onmessage=async e=>{const {id,file}=e.data;try{const hash=await ArchiveAudioTools.hashBlob(file);self.postMessage({id,hash});}catch(err){self.postMessage({id,error:err.message});}};
