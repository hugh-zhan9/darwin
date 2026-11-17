export type DiscoveredAgentIdentity = Readonly<{kind:string;executable?:string;profileRoot?:string}>;
export function canonicalInstancePath(path:string):string;
export function bundledAgentRoot(backend:string):string;
export function captureAgentInstance(kind:string,entry:string|undefined,profileRoot:string|undefined):DiscoveredAgentIdentity;
export function backendOf(id:string):string;
export function nativeId(id:string):string;
export function sessionId(backend:string,id:string):string;
export function displayId(id:string):string;

export function validateCreatedSession<T>(validate: ((session:T)=>unknown)|undefined,session:T):void;
