//==== TAB: Common ====
/*
Torus, faked - from MilkDrop to GLSL ES
Real~Currents / xr-experiential-baselines. Shadertoy: Common, Buffer A, Buffer B and Image tabs.

Nothing here is 3D. For each point round the ring, one line solves for where the tube turns
edge-on to the camera; only those curves are drawn, and feedback smears them into a skin.

The block below is a complete MilkDrop 2 preset: save it as torus-fake.milk.

  .milk                               GLSL ES / Shadertoy
  ----------------------------------  --------------------------------------------
  per_frame_N                         perFrame()                        (Common)
  wave_0 .. wave_3 per_point          perPoint(), stored as texels      (Buffer A)
  sample (0..1)                       smp ("sample" is reserved in GLSL ES)
  drawing the waves, bAdditive=1      distance to each line segment     (Buffer B)
  fDecay, zoom                        the previous frame, scaled        (Buffer B)
  comp_N (HLSL)                       mainImage()                       (Image)

The biggest difference: MilkDrop hands you a line drawer and a memory of the last frame.
In GLSL you build both, which is what the two buffers are for.

----------------------------- begin torus-fake.milk -----------------------------
MILKDROP_PRESET_VERSION=201
PSVERSION=3
PSVERSION_WARP=3
PSVERSION_COMP=3
[preset00]
fRating=3.000000
fDecay=0.860000
zoom=1.012000
nWaveMode=0
fWaveAlpha=0.000000
rot=0.000000
warp=0.000000
ob_a=0.000000
ib_a=0.000000
mv_a=0.000000
wavecode_0_enabled=1
wavecode_0_samples=512
wavecode_0_sep=0
wavecode_0_bSpectrum=0
wavecode_0_bUseDots=0
wavecode_0_bDrawThick=1
wavecode_0_bAdditive=1
wavecode_0_scaling=1.000000
wavecode_0_smoothing=0.000000
wavecode_0_r=0.000000
wavecode_0_g=0.800000
wavecode_0_b=0.900000
wavecode_0_a=1.000000
wave_0_per_point1=uu = sample*6.283185; cu = cos(uu); su = sin(uu);
wave_0_per_point2=wy = 0-0.25; wz = 2.5;
wave_0_per_point3=ey = q9*wy + q10*wz; hz = q9*wz - q10*wy; ex = 0-q10*hz; ez = q9*hz;
wave_0_per_point4=aa = 6.5 - (ex*cu + ey*su); bb = 0-ez;
wave_0_per_point5=vv = atan2(bb,aa) + (acos(max(-1, min(1, 0-3/sqrt(aa*aa + bb*bb)))) + 0);
wave_0_per_point6=dd = q3*0.22 + q4*0.12*(0.5 + 0.5*sin(uu*3));
wave_0_per_point7=dd = dd + 0.65*(0.55*sin(uu*4 + q2*1.2) + 0.35*sin(vv*3 - q2*1.56 + uu*2)*(0.4 + q5) + 0.15*sin(uu*11 + vv*5 + q2*2.4)*q6);
wave_0_per_point8=rr = 3 + max(-0.45, min(0.45, dd*0.5));
wave_0_per_point9=px = (6.5 + rr*cos(vv))*cu; py = (6.5 + rr*cos(vv))*su; pz = rr*sin(vv);
wave_0_per_point10=tx = q9*px + q10*pz; tz = q9*pz - q10*px; ty = q9*py - q10*tz; tz = q10*py + q9*tz;
wave_0_per_point11=tx = 2*tx; ty = 2*ty + 0.5; tz = 2*tz - 5;
wave_0_per_point12=front = above(0-tz, 0.5); dp = if(front, 0-tz, 0.5);
wave_0_per_point13=x = 0.5 + 0.714*q7*tx/dp; y = 0.5 + 0.714*ty/dp;
wave_0_per_point14=a = front*0.55*q11;
wavecode_1_enabled=1
wavecode_1_samples=512
wavecode_1_sep=0
wavecode_1_bSpectrum=0
wavecode_1_bUseDots=0
wavecode_1_bDrawThick=1
wavecode_1_bAdditive=1
wavecode_1_scaling=1.000000
wavecode_1_smoothing=0.000000
wavecode_1_r=0.000000
wavecode_1_g=0.800000
wavecode_1_b=0.900000
wavecode_1_a=1.000000
wave_1_per_point1=uu = sample*6.283185; cu = cos(uu); su = sin(uu);
wave_1_per_point2=wy = 0-0.25; wz = 2.5;
wave_1_per_point3=ey = q9*wy + q10*wz; hz = q9*wz - q10*wy; ex = 0-q10*hz; ez = q9*hz;
wave_1_per_point4=aa = 6.5 - (ex*cu + ey*su); bb = 0-ez;
wave_1_per_point5=vv = atan2(bb,aa) - (acos(max(-1, min(1, 0-3/sqrt(aa*aa + bb*bb)))) + 0);
wave_1_per_point6=dd = q3*0.22 + q4*0.12*(0.5 + 0.5*sin(uu*3));
wave_1_per_point7=dd = dd + 0.65*(0.55*sin(uu*4 + q2*1.2) + 0.35*sin(vv*3 - q2*1.56 + uu*2)*(0.4 + q5) + 0.15*sin(uu*11 + vv*5 + q2*2.4)*q6);
wave_1_per_point8=rr = 3 + max(-0.45, min(0.45, dd*0.5));
wave_1_per_point9=px = (6.5 + rr*cos(vv))*cu; py = (6.5 + rr*cos(vv))*su; pz = rr*sin(vv);
wave_1_per_point10=tx = q9*px + q10*pz; tz = q9*pz - q10*px; ty = q9*py - q10*tz; tz = q10*py + q9*tz;
wave_1_per_point11=tx = 2*tx; ty = 2*ty + 0.5; tz = 2*tz - 5;
wave_1_per_point12=front = above(0-tz, 0.5); dp = if(front, 0-tz, 0.5);
wave_1_per_point13=x = 0.5 + 0.714*q7*tx/dp; y = 0.5 + 0.714*ty/dp;
wave_1_per_point14=a = front*0.55*q11;
wavecode_2_enabled=1
wavecode_2_samples=512
wavecode_2_sep=0
wavecode_2_bSpectrum=0
wavecode_2_bUseDots=0
wavecode_2_bDrawThick=1
wavecode_2_bAdditive=1
wavecode_2_scaling=1.000000
wavecode_2_smoothing=0.000000
wavecode_2_r=0.000000
wavecode_2_g=0.800000
wavecode_2_b=0.900000
wavecode_2_a=1.000000
wave_2_per_point1=uu = sample*6.283185; cu = cos(uu); su = sin(uu);
wave_2_per_point2=wy = 0-0.25; wz = 2.5;
wave_2_per_point3=ey = q9*wy + q10*wz; hz = q9*wz - q10*wy; ex = 0-q10*hz; ez = q9*hz;
wave_2_per_point4=aa = 6.5 - (ex*cu + ey*su); bb = 0-ez;
wave_2_per_point5=vv = atan2(bb,aa) + (acos(max(-1, min(1, 0-3/sqrt(aa*aa + bb*bb)))) + 0.35);
wave_2_per_point6=dd = q3*0.22 + q4*0.12*(0.5 + 0.5*sin(uu*3));
wave_2_per_point7=dd = dd + 0.65*(0.55*sin(uu*4 + q2*1.2) + 0.35*sin(vv*3 - q2*1.56 + uu*2)*(0.4 + q5) + 0.15*sin(uu*11 + vv*5 + q2*2.4)*q6);
wave_2_per_point8=rr = 3 + max(-0.45, min(0.45, dd*0.5));
wave_2_per_point9=px = (6.5 + rr*cos(vv))*cu; py = (6.5 + rr*cos(vv))*su; pz = rr*sin(vv);
wave_2_per_point10=tx = q9*px + q10*pz; tz = q9*pz - q10*px; ty = q9*py - q10*tz; tz = q10*py + q9*tz;
wave_2_per_point11=tx = 2*tx; ty = 2*ty + 0.5; tz = 2*tz - 5;
wave_2_per_point12=front = above(0-tz, 0.5); dp = if(front, 0-tz, 0.5);
wave_2_per_point13=x = 0.5 + 0.714*q7*tx/dp; y = 0.5 + 0.714*ty/dp;
wave_2_per_point14=a = front*0.18*q11;
wavecode_3_enabled=1
wavecode_3_samples=512
wavecode_3_sep=0
wavecode_3_bSpectrum=0
wavecode_3_bUseDots=0
wavecode_3_bDrawThick=1
wavecode_3_bAdditive=1
wavecode_3_scaling=1.000000
wavecode_3_smoothing=0.000000
wavecode_3_r=0.000000
wavecode_3_g=0.800000
wavecode_3_b=0.900000
wavecode_3_a=1.000000
wave_3_per_point1=uu = sample*6.283185; cu = cos(uu); su = sin(uu);
wave_3_per_point2=wy = 0-0.25; wz = 2.5;
wave_3_per_point3=ey = q9*wy + q10*wz; hz = q9*wz - q10*wy; ex = 0-q10*hz; ez = q9*hz;
wave_3_per_point4=aa = 6.5 - (ex*cu + ey*su); bb = 0-ez;
wave_3_per_point5=vv = atan2(bb,aa) - (acos(max(-1, min(1, 0-3/sqrt(aa*aa + bb*bb)))) + 0.35);
wave_3_per_point6=dd = q3*0.22 + q4*0.12*(0.5 + 0.5*sin(uu*3));
wave_3_per_point7=dd = dd + 0.65*(0.55*sin(uu*4 + q2*1.2) + 0.35*sin(vv*3 - q2*1.56 + uu*2)*(0.4 + q5) + 0.15*sin(uu*11 + vv*5 + q2*2.4)*q6);
wave_3_per_point8=rr = 3 + max(-0.45, min(0.45, dd*0.5));
wave_3_per_point9=px = (6.5 + rr*cos(vv))*cu; py = (6.5 + rr*cos(vv))*su; pz = rr*sin(vv);
wave_3_per_point10=tx = q9*px + q10*pz; tz = q9*pz - q10*px; ty = q9*py - q10*tz; tz = q10*py + q9*tz;
wave_3_per_point11=tx = 2*tx; ty = 2*ty + 0.5; tz = 2*tz - 5;
wave_3_per_point12=front = above(0-tz, 0.5); dp = if(front, 0-tz, 0.5);
wave_3_per_point13=x = 0.5 + 0.714*q7*tx/dp; y = 0.5 + 0.714*ty/dp;
wave_3_per_point14=a = front*0.18*q11;
per_frame_1=q1 = time*0.6;
per_frame_2=q2 = time;
per_frame_3=q3 = min(1, bass_att*0.5);
per_frame_4=q4 = max(0, min(1, bass - 1));
per_frame_5=q5 = min(1, mid_att*0.5);
per_frame_6=q6 = min(1, treb_att*0.5);
per_frame_7=q7 = aspectx/aspecty;
per_frame_8=q9 = cos(q1);
per_frame_9=q10 = sin(q1);
per_frame_10=k = 30/max(fps, 1);
per_frame_11=decay = pow(0.86, k); zoom = pow(1.012, k);
per_frame_12=q11 = (1 - decay)/0.14;
comp_1=`shader_body
comp_2=`{
comp_3=`  ret = pow(tex2D(sampler_main, uv).xyz, float3(0.625, 0.625, 0.625));
comp_4=`}
------------------------------ end torus-fake.milk ------------------------------
*/

#define SAMPLES 512          // wavecode_N_samples
#define PER_ROW 128          // the points are stored 128 to a row, 4 rows per wave
#define GROUP 16             // segments per bounding box (only a speed-up; draws nothing)

// .milk: q variables
struct Q { float q1, q2, q3, q4, q5, q6, q9, q10; };

float band(sampler2D audio, float lo, float hi) {
    float s = 0.0;
    for (int i = 0; i < 8; i++) s += texture(audio, vec2(mix(lo, hi, (float(i) + 0.5)/8.0), 0.25)).x;
    return s/8.0;
}

// .milk: per_frame_1 .. per_frame_9
Q perFrame(sampler2D audio, float time) {
    Q q;
    float bass = band(audio, 0.002, 0.021), mid = band(audio, 0.021, 0.21), treb = band(audio, 0.21, 0.70);
    q.q1 = time*0.6;
    q.q2 = time;
    if (bass + mid + treb > 0.003) {
        // Shadertoy's levels are absolute and compressed (measured on getup_full: bass 0.48-0.74,
        // mid 0.02-0.47, treb 0.10-0.42 from the quietest to the loudest passage), where
        // MilkDrop's hover around 1. These ranges map them onto the preset's 0..1 q values.
        q.q3 = smoothstep(0.48, 0.74, bass);
        q.q4 = smoothstep(0.64, 0.73, bass);          // the kick: only the loudest bass frames
        q.q5 = smoothstep(0.05, 0.45, mid);
        q.q6 = smoothstep(0.12, 0.40, treb);
    } else {                                     // nothing in iChannel0: idle at 120 BPM
        q.q3 = 0.55; q.q4 = pow(1.0 - fract(time*2.0), 4.0); q.q5 = 0.5; q.q6 = 0.4;
    }
    q.q9 = cos(q.q1); q.q10 = sin(q.q1);
    return q;
}

// .milk: wave_N_per_point. Returns x, y (screen units, +-1 = half the height) and a.
vec3 perPoint(Q q, int wave, float smp) {
    float side = (wave & 1) == 0 ? 1.0 : -1.0, inner = wave < 2 ? 0.0 : 0.35, alpha = wave < 2 ? 0.55 : 0.18;
    float uu = smp*6.283185, cu = cos(uu), su = sin(uu);
    float wy = -0.25, wz = 2.5;                  // the camera, seen from the torus
    float ey = q.q9*wy + q.q10*wz, hz = q.q9*wz - q.q10*wy, ex = -q.q10*hz, ez = q.q9*hz;
    float aa = 6.5 - (ex*cu + ey*su), bb = -ez;
    float vv = atan(bb, aa) + side*(acos(clamp(-3.0/sqrt(aa*aa + bb*bb), -1.0, 1.0)) + inner);   // the rim
    float dd = q.q3*0.22 + q.q4*0.12*(0.5 + 0.5*sin(uu*3.0));
    dd += 0.65*(0.55*sin(uu*4.0 + q.q2*1.2) + 0.35*sin(vv*3.0 - q.q2*1.56 + uu*2.0)*(0.4 + q.q5)
              + 0.15*sin(uu*11.0 + vv*5.0 + q.q2*2.4)*q.q6);
    float rr = 3.0 + clamp(dd*0.5, -0.45, 0.45);
    float px = (6.5 + rr*cos(vv))*cu, py = (6.5 + rr*cos(vv))*su, pz = rr*sin(vv);
    float tx = q.q9*px + q.q10*pz, tz = q.q9*pz - q.q10*px, ty = q.q9*py - q.q10*tz;
    tz = q.q10*py + q.q9*tz;
    tx = 2.0*tx; ty = 2.0*ty + 0.5; tz = 2.0*tz - 5.0;
#ifdef DOME
    // No .milk counterpart (like mainVR): for WebXR, the same points mapped to a 180-degree
    // equirect dome instead of the preset's flat perspective. x = longitude, y = latitude,
    // +-1 = +-90 degrees; points behind the viewer are not drawn.
    bool front = -tz > 0.0;
    return vec3(atan(tx, -tz)/1.5708, atan(ty, length(vec2(tx, tz)))/1.5708, front ? alpha : 0.0);
#else
    bool front = -tz > 0.5;
    float dp = front ? -tz : 0.5;
    return vec3(1.428*tx/dp, 1.428*ty/dp, front ? alpha : 0.0);
#endif
}

//==== TAB: Buffer A ====   iChannel0 = music (or SoundCloud / microphone)
// The preset's four custom waves, as data. Rows 0-15: 4 x 512 points. Rows 16-19: bounding boxes.
void mainImage(out vec4 fragColor, in vec2 fragCoord) {
    ivec2 c = ivec2(fragCoord);
    fragColor = vec4(0.0);
    if (c.y < 16 && c.x < PER_ROW) {
        int wave = c.y/4, i = (c.y - wave*4)*PER_ROW + c.x;
        fragColor = vec4(perPoint(perFrame(iChannel0, iTime), wave, float(i)/float(SAMPLES - 1)), 1.0);
    } else if (c.y >= 16 && c.y < 20 && c.x < SAMPLES/GROUP) {
        Q q = perFrame(iChannel0, iTime);
        vec4 box = vec4(1e5, 1e5, -1e5, -1e5);
        for (int j = 0; j <= GROUP; j++) {
            int i = min(c.x*GROUP + j, SAMPLES - 1);
            vec3 pt = perPoint(q, c.y - 16, float(i)/float(SAMPLES - 1));
            if (pt.z > 0.0) box = vec4(min(box.xy, pt.xy), max(box.zw, pt.xy));
        }
        fragColor = box;
    }
}

//==== TAB: Buffer B ====   iChannel0 = Buffer A, iChannel1 = Buffer B (linear filter, clamp)
// .milk: fDecay and zoom act on the previous frame, then the waves are added on top.
vec3 pt(int wave, int i) { return texelFetch(iChannel0, ivec2(i % PER_ROW, wave*4 + i/PER_ROW), 0).xyz; }

void mainImage(out vec4 fragColor, in vec2 fragCoord) {
    float k = clamp(iTimeDelta, 0.001, 0.1)*30.0;            // same look at any frame rate
    float decay = pow(0.86, k), zoom = pow(1.012, k), q11 = (1.0 - decay)/0.14;
    vec2 uv = fragCoord/iResolution.xy;
    vec3 col = iFrame == 0 ? vec3(0.0) : texture(iChannel1, (uv - 0.5)/zoom + 0.5).xyz*decay;

    vec2 p = (2.0*fragCoord - iResolution.xy)/iResolution.y;
    float px = 2.0/iResolution.y, wide = max(1.0, iResolution.y/720.0)*px;
    for (int wave = 0; wave < 4; wave++) {
        float line = 0.0;
        for (int g = 0; g < SAMPLES/GROUP; g++) {
            vec4 box = texelFetch(iChannel0, ivec2(g, 16 + wave), 0);
            if (any(lessThan(p, box.xy - 3.0*wide)) || any(greaterThan(p, box.zw + 3.0*wide))) continue;
            for (int j = 0; j < GROUP; j++) {
                int i = g*GROUP + j;
                if (i >= SAMPLES - 1) break;
                vec3 a = pt(wave, i), b = pt(wave, i + 1);
                if (a.z <= 0.0 || b.z <= 0.0) continue;      // behind the camera
                vec2 ab = b.xy - a.xy;
                float s = clamp(dot(p - a.xy, ab)/max(dot(ab, ab), 1e-9), 0.0, 1.0);
                float dist = length(p - a.xy - ab*s);
                line = max(line, a.z*smoothstep(1.5*wide, 0.5*wide, dist));
            }
        }
        col += vec3(0.0, 0.8, 0.9)*line*q11;               // bAdditive=1
    }
    fragColor = vec4(min(col, 1.0), 1.0);
}

//==== TAB: Image ====   iChannel0 = Buffer B
// .milk: comp_ shader. Alpha (no .milk counterpart; Shadertoy ignores it): black is transparent,
// alpha follows brightness, colour is already premultiplied (light added onto black), so the
// strands glow over whatever is behind (passthrough in WebXR AR).
void mainImage(out vec4 fragColor, in vec2 fragCoord) {
    vec3 c = pow(texture(iChannel0, fragCoord/iResolution.xy).xyz, vec3(0.625));
    fragColor = vec4(c, max(c.r, max(c.g, c.b)));
}
