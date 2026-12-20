/**
 * GLSL ES 3.00 for one sheet: a curl about its vertical axis (2.4 per unit of bend), and a soft key light from the
 * top-left that matches the page's drop shadows. Written compact because it ships in the lazy chunk, which has a byte
 * budget. Colours are the page's own: desk #d8d1bd, the back of a sheet #e6e0cc. Beyond 4.2 units from the camera a
 * sheet fades toward the desk, up to 60%.
 */

export const VERTEX = `uniform float uBend;
out vec2 vUv;out vec3 vN;out float vZ;
void main(){vUv=uv;vec3 p=position,n=vec3(0,0,1);float k=uBend*2.4;
if(abs(k)>1e-4){float a=k*p.x;p.x=sin(a)/k;p.z=(1.-cos(a))/k;n=vec3(-sin(a),0,cos(a));}
vN=normalize(normalMatrix*n);vec4 v=modelViewMatrix*vec4(p,1);vZ=-v.z;gl_Position=projectionMatrix*v;}`;

export const FRAGMENT = `uniform sampler2D uMap;
in vec2 vUv;in vec3 vN;in float vZ;
layout(location=0)out vec4 o;
void main(){vec3 n=normalize(vN);bool f=gl_FrontFacing;if(!f)n=-n;
float l=.8+.24*dot(n,normalize(vec3(-.45,.6,.66)));
vec3 c=f?texture(uMap,vUv).rgb*l:mix(vec3(.9,.878,.8),texture(uMap,vec2(1.-vUv.x,vUv.y)).rgb,.1)*l*.9;
vec2 e=min(vUv,1.-vUv);c*=mix(.74,1.,smoothstep(0.,.02,min(e.x,e.y)));
o=vec4(mix(c,vec3(.847,.82,.741),clamp((vZ-4.2)*.22,0.,.6)),1);}`;
