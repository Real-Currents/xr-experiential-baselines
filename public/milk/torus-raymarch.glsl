/*
Torus, ray-marched - from MilkDrop to GLSL ES
Real~Currents / xr-experiential-baselines. Shadertoy: Image tab only, iChannel0 = music (optional).

One torus, two dialects. The block below is a complete MilkDrop 2 preset: save it as
torus-raymarch.milk. The GLSL under it does the same job with the same names.

  .milk                               GLSL ES / Shadertoy
  ----------------------------------  --------------------------------------------
  per_frame_N                         perFrame()
  q1 .. q10                           globals of the same name
  bass_att, mid_att, treb_att         band() over iChannel0 (row 0 = spectrum)
  time                                iTime
  comp_N (HLSL)                       the functions below, in the same order
  shader_body { ret = ... }           mainImage() { fragColor = ... }
  uv (y down)                         fragCoord/iResolution.xy (y up)
  float3, lerp, atan2                 vec3, mix, atan
  (none)                              mainVR(): the same rays, one set per eye

MilkDrop's levels hover around 1; Shadertoy's run 0 to 1. Only perFrame() knows the difference.

----------------------------- begin torus-raymarch.milk -----------------------------
MILKDROP_PRESET_VERSION=201
PSVERSION=3
PSVERSION_WARP=3
PSVERSION_COMP=3
[preset00]
fRating=3.000000
fDecay=0.000000
zoom=1.000000
nWaveMode=0
fWaveAlpha=0.000000
rot=0.000000
warp=0.000000
ob_a=0.000000
ib_a=0.000000
mv_a=0.000000
per_frame_1=q1 = time*0.6;
per_frame_2=q2 = time;
per_frame_3=q3 = min(1, bass_att*0.5);
per_frame_4=q4 = max(0, min(1, bass - 1));
per_frame_5=q5 = min(1, mid_att*0.5);
per_frame_6=q6 = min(1, treb_att*0.5);
per_frame_7=q7 = aspectx/aspecty;
per_frame_8=q9 = cos(q1);
per_frame_9=q10 = sin(q1);
comp_1=`float surf(float uu, float vv) {
comp_2=`  float dd = q3*0.22 + q4*0.12*(0.5 + 0.5*sin(uu*3.0));
comp_3=`  dd += 0.65*(0.55*sin(uu*4.0 + q2*1.2)
comp_4=`            + 0.35*sin(vv*3.0 - q2*1.56 + uu*2.0)*(0.4 + q5)
comp_5=`            + 0.15*sin(uu*11.0 + vv*5.0 + q2*2.4)*q6);
comp_6=`  return clamp(dd*0.5, -0.45, 0.45);
comp_7=`}
comp_8=`float3 point3(float uu, float vv) {
comp_9=`  float rr = 3.0 + surf(uu, vv);
comp_10=`  return float3((6.5 + rr*cos(vv))*cos(uu), (6.5 + rr*cos(vv))*sin(uu), rr*sin(vv));
comp_11=`}
comp_12=`float3 toWorld(float3 p) {
comp_13=`  p = float3(q9*p.x + q10*p.z, p.y, q9*p.z - q10*p.x);
comp_14=`  return float3(p.x, q9*p.y - q10*p.z, q10*p.y + q9*p.z);
comp_15=`}
comp_16=`float3 toTorus(float3 p) {
comp_17=`  p = float3(p.x, q9*p.y + q10*p.z, q9*p.z - q10*p.y);
comp_18=`  return float3(q9*p.x - q10*p.z, p.y, q9*p.z + q10*p.x);
comp_19=`}
comp_20=`float3 scene(float3 ro, float3 rd) {
comp_21=`  float3 accent = float3(0.0, 0.8, 0.9), accent2 = float3(0.2, 0.3, 0.6), horizon = float3(0.2, 0.3, 0.6);
comp_22=`  float3 col = lerp(horizon, float3(0.0, 0.10, 0.11), smoothstep(-0.25, 0.75, rd.y))*0.25;
comp_23=`  float3 o = toTorus(ro - float3(0.0, 0.5, -5.0))*0.5, d = toTorus(rd);
comp_24=`  float t = 0.0, h = 1.0, uu = 0.0, vv = 0.0;
comp_25=`  for (int i = 0; i < 48; i++) {
comp_26=`    float3 p = o + d*t;
comp_27=`    float w = length(p.xy) - 6.5;
comp_28=`    uu = atan2(p.y, p.x); vv = atan2(p.z, w);
comp_29=`    h = length(float2(w, p.z)) - 3.0 - surf(uu, vv);
comp_30=`    if (h < 0.01 || t > 40.0) break;
comp_31=`    t += h*0.7;
comp_32=`  }
comp_33=`  if (h < 0.01) {
comp_34=`    float3 a = point3(uu, vv);
comp_35=`    float3 n = toWorld(normalize(cross(point3(uu + 0.004, vv) - a, point3(uu, vv + 0.004) - a)));
comp_36=`    float g = rd.y*0.5 + 0.5, az = atan2(rd.z, rd.x);
comp_37=`    float3 glow = lerp(horizon, accent, smoothstep(0.15, 0.95, g));
comp_38=`    glow += accent2*pow(0.5 + 0.5*sin(az*9.0 + g*14.0 - q2*(0.6 + 1.5*q5)), 6.0)*(0.3 + 1.2*q6);
comp_39=`    glow += accent*clamp(surf(uu, vv)*1.5, 0.0, 1.0)*(0.4 + 0.6*q4);
comp_40=`    float rim = pow(1.0 - abs(dot(n, rd)), 3.0);
comp_41=`    col = glow*(0.02 + 0.5*rim)*smoothstep(2.0, 6.0, t*2.0)
comp_42=`        + float3(0.035, 0.035, 0.045)*(0.35 + 0.5*clamp(n.y, 0.0, 1.0));
comp_43=`  }
comp_44=`  return pow(clamp(col*1.6, 0.0, 1.0), float3(0.4545, 0.4545, 0.4545));
comp_45=`}
comp_46=`shader_body
comp_47=`{
comp_48=`  float2 p = float2((uv.x*2.0 - 1.0)/q7, 1.0 - uv.y*2.0);
comp_49=`  ret = scene(float3(0.0, 0.0, 0.0), normalize(float3(p*0.7002, -1.0)));
comp_50=`}
------------------------------ end torus-raymarch.milk ------------------------------
*/

#define STEPS 48

float q1, q2, q3, q4, q5, q6, q9, q10;          // same jobs as in the preset
float sceneHit;                                 // 1 where the last scene() ray hit the ring (mainVR alpha)

// Mean level between two points of the spectrum (row 0 of Shadertoy's audio texture).
float band(float lo, float hi) {
    float s = 0.0;
    for (int i = 0; i < 8; i++) s += texture(iChannel0, vec2(mix(lo, hi, (float(i) + 0.5)/8.0), 0.25)).x;
    return s/8.0;
}

// .milk: per_frame_1 .. per_frame_9
void perFrame() {
    float bass = band(0.002, 0.021), mid = band(0.021, 0.21), treb = band(0.21, 0.70);
    q1 = iTime*0.6;
    q2 = iTime;
    if (bass + mid + treb > 0.003) {
        // Shadertoy's levels are absolute and compressed (measured on getup_full: bass 0.48-0.74,
        // mid 0.02-0.47, treb 0.10-0.42 from the quietest to the loudest passage), where
        // MilkDrop's hover around 1. These ranges map them onto the preset's 0..1 q values.
        q3 = smoothstep(0.48, 0.74, bass);
        q4 = smoothstep(0.64, 0.73, bass);          // the kick: only the loudest bass frames
        q5 = smoothstep(0.05, 0.45, mid);
        q6 = smoothstep(0.12, 0.40, treb);
    } else {                                     // nothing in iChannel0: idle at 120 BPM
        q3 = 0.55; q4 = pow(1.0 - fract(iTime*2.0), 4.0); q5 = 0.5; q6 = 0.4;
    }
    q9 = cos(q1); q10 = sin(q1);
}

// .milk: comp_ helper functions, in the same order
float surf(float uu, float vv) {
    float dd = q3*0.22 + q4*0.12*(0.5 + 0.5*sin(uu*3.0));
    dd += 0.65*(0.55*sin(uu*4.0 + q2*1.2)
              + 0.35*sin(vv*3.0 - q2*1.56 + uu*2.0)*(0.4 + q5)
              + 0.15*sin(uu*11.0 + vv*5.0 + q2*2.4)*q6);
    return clamp(dd*0.5, -0.45, 0.45);
}
vec3 point3(float uu, float vv) {
    float rr = 3.0 + surf(uu, vv);
    return vec3((6.5 + rr*cos(vv))*cos(uu), (6.5 + rr*cos(vv))*sin(uu), rr*sin(vv));
}
vec3 toWorld(vec3 p) {
    p = vec3(q9*p.x + q10*p.z, p.y, q9*p.z - q10*p.x);
    return vec3(p.x, q9*p.y - q10*p.z, q10*p.y + q9*p.z);
}
vec3 toTorus(vec3 p) {
    p = vec3(p.x, q9*p.y + q10*p.z, q9*p.z - q10*p.y);
    return vec3(q9*p.x - q10*p.z, p.y, q9*p.z + q10*p.x);
}
vec3 scene(vec3 ro, vec3 rd) {
    vec3 accent = vec3(0.0, 0.8, 0.9), accent2 = vec3(0.2, 0.3, 0.6), horizon = vec3(0.2, 0.3, 0.6);
    vec3 col = mix(horizon, vec3(0.0, 0.10, 0.11), smoothstep(-0.25, 0.75, rd.y))*0.25;
    vec3 o = toTorus(ro - vec3(0.0, 0.5, -5.0))*0.5, d = toTorus(rd);
    float t = 0.0, h = 1.0, uu = 0.0, vv = 0.0;
    for (int i = 0; i < STEPS; i++) {
        vec3 p = o + d*t;
        float w = length(p.xy) - 6.5;
        uu = atan(p.y, p.x); vv = atan(p.z, w);
        h = length(vec2(w, p.z)) - 3.0 - surf(uu, vv);
        if (h < 0.01 || t > 40.0) break;
        t += h*0.7;
    }
    if (h < 0.01) {
        vec3 a = point3(uu, vv);
        vec3 n = toWorld(normalize(cross(point3(uu + 0.004, vv) - a, point3(uu, vv + 0.004) - a)));
        float g = rd.y*0.5 + 0.5, az = atan(rd.z, rd.x);
        vec3 glow = mix(horizon, accent, smoothstep(0.15, 0.95, g));
        glow += accent2*pow(0.5 + 0.5*sin(az*9.0 + g*14.0 - q2*(0.6 + 1.5*q5)), 6.0)*(0.3 + 1.2*q6);
        glow += accent*clamp(surf(uu, vv)*1.5, 0.0, 1.0)*(0.4 + 0.6*q4);
        float rim = pow(1.0 - abs(dot(n, rd)), 3.0);
        col = glow*(0.02 + 0.5*rim)*smoothstep(2.0, 6.0, t*2.0)
            + vec3(0.035, 0.035, 0.045)*(0.35 + 0.5*clamp(n.y, 0.0, 1.0));
    }
    sceneHit = h < 0.01 ? 1.0 : 0.0;
    return pow(clamp(col*1.6, 0.0, 1.0), vec3(0.4545));
}

// .milk: shader_body (ret -> fragColor, uv -> fragCoord/iResolution.xy with y pointing up)
void mainImage(out vec4 fragColor, in vec2 fragCoord) {
    perFrame();
    vec2 p = (2.0*fragCoord - iResolution.xy)/iResolution.y;
    fragColor = vec4(scene(vec3(0.0), normalize(vec3(p*0.7002, -1.0))), 1.0);
}

// No .milk counterpart: Shadertoy's VR entry point. Same scene, one ray per eye, so real depth.
// SKY_OPACITY: the sky's alpha where a ray misses the ring (the ring stays opaque), premultiplied,
// as the app blends its sky dome over passthrough in AR. Default 1 (opaque, as on Shadertoy).
#ifndef SKY_OPACITY
#define SKY_OPACITY 1.0
#endif
void mainVR(out vec4 fragColor, in vec2 fragCoord, in vec3 fragRayOri, in vec3 fragRayDir) {
    perFrame();
    vec3 c = scene(fragRayOri, normalize(fragRayDir));
    float a = mix(SKY_OPACITY, 1.0, sceneHit);
    fragColor = vec4(c*a, a);
}
