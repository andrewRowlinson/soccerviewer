// Pose-driven players: SkillCorner body-pose joints (29 per detected player,
// 25 fps, pitch metres) retargeted onto the 14-bone player.
//
// Every bone gets an anatomical frame built from two joint vectors: the limb
// direction and a hinge normal or lateral axis. The same frame built from the
// model's natural standing pose (assets/natural_pose.json, measured in
// Blender) is the reference, so a bone's world rotation is
//     W = (F_target · F_naturalᵀ) · W_natural,   W_natural = R_restToNatural · W_rest
// and the model keeps its own limb lengths, taking only directions from the
// data. Local quaternions follow parents first; the clips never know.
//
// Frame rate: pose frame = 2.5 × tracking frame_id. Poses are interpolated
// between the two neighbouring pose frames and smoothed with a short EMA.
// The body is grounded on the MODEL (SkillCorner's z is a soft estimate: its
// feet sit under the turf in a sixth of the frames, a hand's width under in
// one frame in fifty): whichever point that can meet the turf is lowest —
// soles, knees, seat, hands, shoulders, head — is lifted onto it at once,
// and settles back onto it through a slow EMA, so a jump still lifts.
//
// Placement: the pose is anchored on the tracked position (mid-hip over the
// track), because the pose detections sit 0.3 m (median) to 2 m from the
// extrapolated tracking the rest of the viewer is built on; ?poseabs places
// it at the pose data's own coordinates instead. Joints come and go (about
// three quarters of the player-frames of a phase carry them), so a pose
// blends in over 0.15 s and, when it drops out, the last one is held and
// blends back to the clip over 0.4 s, the root going back where the clip
// keeps it (the clips never move a bone's position, so nothing else would).
//
// Raw mode does none of that: no smoothing, no grounding, no anchoring on
// the track, no blend with the clip and no limit on the head. The hips and
// every direction are the feed's. The model's legs are longer than most
// players', so its feet can sink where the feed's do not: the pose dots
// (setDots) are then the feed's own joints.
//
// Throw-ins: the ball tracker names the release late (its first flight
// sample comes a tenth to a third of a second after the thrower's hands have
// opened, in most clean throws), so once the data is open each posed
// thrower's hold is read off it and the throw's release is moved to the
// frame his hands open (refineThrows); the viewer's throw glue flies the
// ball from there.
//
// Sources: a file at a URL is loaded whole (the 12 s sample, ?pose=<url>);
// a match's converted pose cache in OPFS (pose-store.js, written by the
// landing page) is read by window around the playhead, so a full match of
// 45 million joint observations costs a few MB of memory.
import * as THREE from 'three';
import NAT from './assets/natural_pose.json';
import { JOINTS, NJ, POSE_PER_TRACKING, openPoseStore } from './pose-store.js';
export { JOINTS };
const JI = Object.fromEntries(JOINTS.map((n, i) => [n, i]));
// the page's CSP allows same-origin fetches only, so a pose file must be
// served beside the app: for the prototype, dropped into dist/pose/ after
// the build (never public/, which ships). The sample is
// data/bodypose/sample_1925299_phase406.jsonl.gz in SkillCorner/opendata
export const SAMPLE_URL = new URL('../pose/sample_1925299_phase406.jsonl.gz', location.href).href;

const SMOOTH_TAU = 0.05;        // s, joint EMA
const GROUND_TAU = 0.5;         // s, the body settles onto the turf this fast; it is lifted out of it at once
export const ANKLE_TO_SOLE = 0.088;    // m, the model's ankle joint above its boot sole (idle: ankle 0.092, sole 0.004)
// what can meet the turf: [bone, the flesh under its joint]; the hands are
// the forearms' far ends (FOREARM along local -z, as the viewer's wristOf)
// the body's contact points: a bone's joint and how far the skin lies below
// it, measured on the model (the lowest skinned vertex of each bone against
// its joint, with the body lying as a slide or a get-up lays it): the
// kneecap, the seat under the hip, the pelvis and the belly or back for a
// body prone or supine, the point of the elbow, the shoulder, the crown
export const CONTACTS = [['left_ankle', ANKLE_TO_SOLE], ['right_ankle', ANKLE_TO_SOLE], ['left_knee', 0.08], ['right_knee', 0.08],
                  ['left_thigh', 0.12], ['right_thigh', 0.12], ['body', 0.13], ['middle', 0.13],
                  ['left_elbow', 0.075], ['right_elbow', 0.075], ['left_shoulder', 0.08], ['right_shoulder', 0.08],
                  ['head', 0.12]];
// the forearm bone runs from the elbow: the wrist FOREARM along it, the
// fingertips HAND_END (a hand planted flat has both on the turf; one
// propping the body up, forearm angled down, has the fingertips lowest)
export const FOREARM = 0.27, WRIST_PAD = 0.03, HAND_END = 0.48, HAND_PAD = 0.02;
// the boot's hull, relative to the ankle joint in the frame the grounding
// below turns from: the bone's rotation in the natural pose (natW), where
// the model's foot points a little down, so the ball of the foot is the
// lowest point (metres; +z forward, +x the left foot's outer side).
// Measured on the model: the boot's extreme vertex in each of 200
// directions over the whole sphere (83 distinct), so that a foot turned
// any way — pointed down, rolled onto its edge in a slide, heel struck,
// tucked under with the sole up — is grounded by the part of the boot that
// is lowest. One point under the ankle (ANKLE_TO_SOLE) is
// right for a flat foot only. SOLE_L is the left boot; the right its mirror
const BOOT = [
  [-0.004, 0.049, -0.04], [-0.019, 0.046, -0.037], [0.021, 0.031, 0.048], [0.009, 0.047, -0.04], [-0.012, 0.048, -0.038],
  [-0.021, 0.046, -0.033], [0.024, 0.027, 0.062], [0.002, 0.024, 0.055], [0.03, 0.026, 0.06], [-0.025, 0.043, -0.029],
  [-0.016, 0.021, 0.046], [0.072, -0.085, 0.176], [0.016, 0.042, -0.039], [-0.008, 0.042, -0.047], [0.051, -0.074, 0.177],
  [0.033, 0.027, -0.037], [-0.005, 0.02, -0.068], [0.024, 0.029, -0.047], [0.053, -0.079, 0.18], [-0.015, 0.019, -0.067],
  [0.081, -0.06, 0.128], [0.012, 0.018, -0.065], [-0.035, 0.009, -0.062], [0.027, -0.081, 0.173], [-0.017, 0.014, -0.07],
  [0.083, -0.085, 0.165], [-0.033, 0.03, -0.022], [0.076, -0.049, 0.113], [-0.001, -0.06, 0.133], [0.004, 0.002, -0.076],
  [-0.039, 0.005, -0.052], [0.042, -0.081, 0.18], [-0.019, 0.004, -0.075], [-0.027, 0.019, 0.024], [0.064, -0.08, 0.179],
  [0.041, 0.014, -0.034], [-0.013, -0.001, -0.078], [0.018, 0.002, -0.068], [-0.028, 0.007, -0.069], [0.089, -0.079, 0.139],
  [0.005, -0.078, 0.149], [0.038, -0.093, 0.179], [-0.017, -0.002, -0.077], [-0.037, 0.007, -0.006], [0.023, -0.02, -0.068],
  [0.063, -0.094, 0.18], [-0.032, -0.02, -0.071], [0.026, -0.092, 0.174], [0.001, -0.02, -0.081], [0.034, -0.003, -0.052],
  [-0.025, -0.013, -0.076], [0.087, -0.088, 0.154], [0.004, -0.082, 0.149], [0.004, -0.015, -0.08], [0.086, -0.075, 0.108],
  [-0.013, -0.012, -0.08], [-0.04, -0.07, -0.05], [0.05, -0.092, 0.182], [0.071, -0.092, 0.177], [0.029, -0.023, -0.06],
  [-0.018, -0.019, -0.079], [0.082, -0.094, 0.164], [-0.004, -0.086, 0.128], [0.015, -0.027, -0.074], [-0.036, -0.068, -0.057],
  [0.085, -0.093, 0.119], [0.075, -0.095, 0.173], [0.012, -0.07, -0.065], [0.004, -0.092, 0.147], [-0.035, -0.077, -0.053],
  [0.085, -0.089, 0.112], [-0.034, -0.078, -0.054], [-0.009, -0.087, 0.108], [0.085, -0.096, 0.141], [0.014, -0.095, 0.159],
  [0.007, -0.078, -0.062], [0.01, -0.095, 0.154], [0.068, -0.116, 0.144], [0.068, -0.11, 0.109], [0.035, -0.097, 0.174],
  [0.009, -0.109, 0.117], [0.049, -0.099, 0.175], [0.029, -0.114, 0.144],
];
export const SOLE_L = BOOT.map(([x, y, z]) => new THREE.Vector3(x, y, z));
export const SOLE_R = BOOT.map(([x, y, z]) => new THREE.Vector3(-x, y, z));
// The other parts that meet the turf, measured the same way (the mesh's
// extreme vertex in 120 directions, in each bone's natural-pose frame):
// the pelvis (body), the trunk (middle: up to the shoulders), a thigh with
// its buttock, the head, an upper arm with its shoulder, a forearm with its
// hand. A man on his back,
// his side or his face then rests on the part of him that is lowest,
// where one pad under the joint was right for one lie only. The right
// thigh and arms are the left's mirror. Knees keep a pad (CONTACTS): near
// enough round
const PARTS = {
  left_elbow: [   // the forearm with its hand (the model has no hand bone), 47 distinct extremes
    [0.01, 0.042, 0.033], [0.018, 0.037, 0.002], [0.003, 0.039, 0.044], [0.172, -0.181, 0.336], [0.176, -0.162, 0.3], [0.099, -0.17, 0.335],
    [-0.026, -0.015, -0.024], [0.17, -0.133, 0.235], [0.172, -0.206, 0.362], [-0.035, -0.017, -0.016], [-0.017, -0.013, -0.029], [0.18, -0.185, 0.332],
    [-0.01, 0.016, 0.054], [0.017, 0.01, -0.017], [0.168, -0.219, 0.374], [0.204, -0.189, 0.259], [0.085, -0.179, 0.328], [0.002, -0.005, -0.03],
    [0.175, -0.222, 0.371], [0.023, 0.02, -0.007], [0.22, -0.247, 0.301], [-0.032, -0.018, 0.038], [0.171, -0.221, 0.374], [0.205, -0.203, 0.235],
    [0.088, -0.181, 0.332], [0.207, -0.257, 0.349], [0.224, -0.269, 0.309], [0.174, -0.226, 0.373], [0.21, -0.225, 0.243], [0.223, -0.27, 0.312],
    [0.224, -0.271, 0.306], [0.206, -0.26, 0.351], [0.215, -0.256, 0.257], [0.165, -0.227, 0.372], [0.203, -0.257, 0.354], [0.216, -0.264, 0.263],
    [0.084, -0.182, 0.323], [-0.005, -0.025, -0.021], [0.168, -0.231, 0.371], [0.222, -0.271, 0.314], [0.089, -0.186, 0.328], [0.209, -0.266, 0.261],
    [0.194, -0.265, 0.346], [0.22, -0.274, 0.312], [-0.009, -0.042, 0.007], [0.216, -0.277, 0.31], [0.206, -0.269, 0.264],
  ],
  body: [
    [0.141, 0.104, 0.094], [-0.126, 0.104, 0.111], [0, 0.118, -0.144], [0.126, 0.104, 0.111], [-0.163, 0.099, 0.051], [0.083, 0.109, -0.113],
    [-0.086, 0.102, 0.138], [-0.037, 0.117, -0.138], [0.154, 0.102, 0.074], [-0.154, 0.102, 0.074], [0.037, 0.117, -0.138], [0.086, 0.102, 0.138],
    [-0.098, 0.105, -0.1], [0.163, 0.099, 0.051], [-0.107, 0.104, 0.126], [-0.042, 0.096, 0.154], [-0.063, 0.114, -0.126], [-0.141, 0.104, 0.094],
    [0.107, 0.104, 0.126], [-0.156, 0.085, -0.032], [0.144, 0.089, -0.052], [0.063, 0.114, -0.126], [0.042, 0.096, 0.154], [-0.121, 0.096, -0.079],
    [0.17, 0.081, 0.022], [-0.17, 0.081, 0.022], [0.132, 0.093, -0.067], [0.166, 0.082, -0.005], [-0.084, -0.018, 0.168], [-0.028, 0.087, -0.147],
    [0.159, 0.035, 0.099], [-0.175, 0.032, 0.071], [0.091, 0.043, -0.125], [0, -0.028, 0.184], [-0.145, -0.014, -0.086], [0.175, 0.032, 0.071],
    [-0.159, 0.035, 0.099], [0.028, 0.009, -0.156], [0.083, -0.019, 0.169], [-0.176, 0.03, 0.011], [0.146, -0.015, -0.086], [-0.056, -0.03, 0.178],
    [-0.061, -0.028, -0.146], [0.061, -0.029, -0.146], [0.056, -0.03, 0.179], [-0.148, -0.038, -0.078], [0.16, -0.007, -0.057], [-0.042, -0.027, -0.151],
    [0.148, -0.039, -0.077], [-0.028, -0.041, 0.183], [-0.125, -0.05, -0.098], [0.104, -0.064, -0.108], [0.027, -0.04, 0.183], [-0.012, -0.169, -0.094],
    [0.044, -0.153, -0.094], [-0.014, -0.097, 0.149], [-0.044, -0.153, -0.093], [0.014, -0.097, 0.149], [0, -0.103, 0.145],
  ],
  middle: [
    [0.103, 0.429, -0.034], [-0.142, 0.424, -0.036], [0.024, 0.433, -0.037], [0.142, 0.424, -0.036], [-0.024, 0.413, 0.077], [0.016, 0.411, 0.079],
    [-0.195, 0.391, -0.049], [0.195, 0.391, -0.049], [-0.131, 0.393, 0.053], [-0.124, 0.405, -0.067], [0.138, 0.379, 0.069], [-0.138, 0.379, 0.069],
    [0.124, 0.405, -0.067], [0.138, 0.344, 0.098], [-0.138, 0.344, 0.098], [-0.135, 0.388, -0.078], [0.103, 0.313, 0.123], [-0.152, 0.314, 0.105],
    [0.106, 0.386, -0.083], [0.152, 0.314, 0.105], [0.208, 0.344, -0.064], [-0.105, 0.262, 0.143], [-0.208, 0.344, -0.064], [-0.164, 0.299, 0.098],
    [0.142, 0.366, -0.086], [0.105, 0.262, 0.143], [-0.149, 0.298, 0.112], [-0.13, 0.322, -0.098], [0.164, 0.299, 0.098], [0, 0.203, 0.164],
    [-0.163, 0.285, 0.103], [0, 0.002, -0.14], [0.129, 0.236, 0.134], [0.205, 0.318, -0.069], [-0.1, 0.216, 0.148], [-0.042, -0.001, -0.132],
    [0.175, 0.223, 0.069], [-0.179, 0.178, 0.049], [0.07, -0.004, -0.117], [0, -0.032, 0.163], [-0.205, 0.318, -0.069], [0.169, -0.017, 0.006],
    [-0.109, 0.001, 0.124], [0.126, 0, 0.11], [-0.169, -0.017, 0.006], [0.13, -0.021, -0.069], [-0.119, -0.016, -0.079], [0.169, -0.016, 0.028],
    [-0.153, -0.008, 0.075], [0.042, -0.001, -0.132], [0.087, 0, 0.137], [-0.161, -0.032, -0.022], [0.161, -0.032, -0.022], [-0.087, 0, 0.137],
    [0.153, -0.008, 0.075], [-0.169, -0.016, 0.028], [-0.151, -0.029, -0.042], [-0.141, -0.003, 0.093], [0.151, -0.029, -0.042], [-0.162, -0.013, 0.053],
  ],
  left_thigh: [
    [0.055, 0.007, 0.001], [0.044, 0.002, -0.033], [0.036, 0.002, -0.015], [0.059, 0.001, -0.02], [0.009, -0.026, 0.13], [-0.004, -0.023, -0.099],
    [-0.008, -0.037, 0.133], [-0.095, -0.077, -0.116], [0.064, -0.032, 0.102], [-0.074, -0.056, -0.074], [0.078, -0.016, 0.046], [-0.039, -0.059, 0.138],
    [0.025, -0.04, 0.14], [0.076, -0.025, 0.074], [-0.103, -0.095, 0.049], [-0.118, -0.168, 0.144], [0.045, -0.035, 0.122], [-0.125, -0.127, -0.115],
    [0.042, -0.016, -0.056], [0.007, -0.063, 0.155], [-0.143, -0.165, -0.05], [0.022, -0.03, -0.081], [0.101, -0.177, 0.061], [-0.08, -0.096, -0.117],
    [0.058, -0.189, 0.135], [0.088, -0.237, -0.003], [0.095, -0.309, 0.085], [0.007, -0.322, -0.068], [0.035, -0.322, 0.139], [0.09, -0.435, 0.029],
    [0.072, -0.322, 0.119], [0.077, -0.419, 0.003], [0.012, -0.322, 0.142], [-0.121, -0.164, -0.107], [0.08, -0.481, 0.048], [-0.03, -0.322, -0.08],
    [0.055, -0.457, 0.096], [-0.125, -0.178, -0.096], [-0.008, -0.322, 0.139], [-0.05, -0.322, -0.072], [0.066, -0.489, 0.069], [-0.006, -0.475, 0.022],
    [0.056, -0.491, 0.078], [0.017, -0.491, 0.063], [0.038, -0.493, 0.077], [0.003, -0.481, 0.042],
  ],
  head: [
    [0.003, 0.17, -0.005], [-0.025, 0.17, 0.042], [0.012, 0.167, -0.023], [0.007, 0.16, 0.064], [-0.033, 0.168, 0.013], [0.043, 0.153, -0.032],
    [-0.019, 0.157, -0.052], [0.028, 0.158, 0.048], [-0.044, 0.157, 0.049], [-0.001, 0.151, -0.065], [-0.035, 0.152, -0.049], [0.055, 0.141, -0.042],
    [0.039, 0.143, 0.067], [-0.054, 0.154, 0.012], [0.007, 0.124, 0.11], [-0.04, 0.14, -0.06], [0.067, 0.134, 0.001], [-0.059, 0.115, 0.092],
    [0.017, 0.117, -0.088], [0.021, 0.124, 0.107], [-0.077, 0.128, -0.013], [0.065, 0.125, -0.051], [-0.028, 0.125, 0.103], [-0.01, 0.139, -0.075],
    [0.058, 0.11, 0.087], [-0.086, 0.115, 0.02], [0.027, 0.095, 0.123], [-0.061, 0.116, -0.059], [0.079, 0.118, -0.01], [0.048, 0.098, 0.105],
    [-0.092, 0.104, 0.009], [0.07, 0.1, -0.062], [0.008, 0.1, 0.127], [-0.047, 0.099, -0.083], [0.082, 0.091, 0.047], [-0.083, 0.1, 0.059],
    [-0.08, 0.082, -0.045], [0.085, 0.092, -0.033], [-0.019, 0.097, 0.123], [-0.008, 0.096, -0.095], [0.06, 0.092, 0.09], [-0.054, 0.085, -0.082],
    [0.087, 0.089, 0.003], [-0.066, 0.095, 0.087], [0.013, 0.074, -0.098], [0.034, 0.093, 0.119], [-0.092, 0.074, -0.017], [0.071, 0.088, -0.062],
    [0, -0.001, 0.13], [-0.033, 0.062, -0.094], [-0.088, 0.092, 0.048], [0.03, 0.04, -0.089], [-0.076, 0.058, -0.058], [0.09, 0.033, -0.011],
    [-0.009, 0.001, 0.127], [-0.012, 0.042, -0.096], [0.037, -0.035, 0.097], [-0.085, 0.01, -0.009], [0.067, 0.016, -0.056], [-0.043, 0.036, -0.084],
    [0.081, -0.006, 0.005], [-0.042, -0.048, 0.082], [0.019, -0.007, -0.079], [0, -0.068, 0.109], [0.085, 0.01, -0.009], [-0.009, -0.006, -0.079],
    [0.035, -0.065, 0.076], [-0.052, -0.047, 0.058], [0.03, -0.01, -0.075], [-0.058, -0.011, -0.049], [0.051, -0.061, 0.014], [-0.016, -0.069, 0.101],
    [0.015, -0.066, 0.104], [-0.051, -0.061, 0.014], [0.059, -0.029, -0.022], [-0.039, -0.008, -0.067], [-0.035, -0.063, 0.082], [-0.008, -0.076, 0.098],
    [0.015, -0.074, 0.095], [-0.043, -0.069, 0.025], [0.025, -0.081, 0.046], [-0.015, -0.075, 0.091], [0.009, -0.073, 0.023], [-0.025, -0.081, 0.046],
    [-0.013, -0.085, 0.052], [0.013, -0.085, 0.052],
  ],
  left_shoulder: [
    [-0.009, 0.069, -0.004], [-0.047, 0.069, 0.005], [-0.025, 0.065, -0.023], [-0.003, 0.067, 0.014], [-0.059, 0.058, -0.009], [0.019, 0.061, -0.011],
    [-0.043, 0.067, 0.02], [0.029, 0.052, 0.029], [0.003, 0.059, -0.031], [-0.008, 0.055, 0.045], [0.058, 0.036, -0.018], [-0.048, 0.051, 0.045],
    [-0.023, 0.05, -0.048], [0.042, 0.038, -0.041], [-0.021, 0.042, 0.058], [0.066, 0.028, 0.006], [-0.056, 0.038, 0.055], [0.02, 0.032, -0.06],
    [0.02, 0.044, 0.046], [0.056, 0.025, -0.043], [0.195, -0.147, 0.02], [0.036, 0.021, -0.062], [0.2, -0.152, 0.009], [-0.001, 0.022, -0.071],
    [-0.034, -0.026, 0.085], [0.032, -0.002, -0.072], [0.078, -0.045, 0.059], [0.205, -0.182, -0.011], [-0.047, 0.006, 0.071], [-0.003, -0.021, -0.084],
    [0.174, -0.156, 0.036], [0.181, -0.203, -0.032], [0.135, -0.139, 0.049], [-0.006, -0.04, -0.082], [0.19, -0.199, -0.026], [-0.012, -0.049, 0.082],
    [-0.007, -0.059, -0.076], [-0.004, -0.106, -0.061], [-0.013, -0.116, 0.008], [0.135, -0.16, 0.043], [0.159, -0.202, -0.037], [0.131, -0.178, 0.034],
    [0.147, -0.221, -0.01], [0.128, -0.203, 0.013],
  ],
};
const vecs = (pts, m = 1) => pts.map(([x, y, z]) => new THREE.Vector3(m * x, y, z));
export const HULLS = {
  left_ankle: SOLE_L, right_ankle: SOLE_R,
  body: vecs(PARTS.body), middle: vecs(PARTS.middle), head: vecs(PARTS.head),
  left_thigh: vecs(PARTS.left_thigh), right_thigh: vecs(PARTS.left_thigh, -1),
  left_shoulder: vecs(PARTS.left_shoulder), right_shoulder: vecs(PARTS.left_shoulder, -1),
  left_elbow: vecs(PARTS.left_elbow), right_elbow: vecs(PARTS.left_elbow, -1),
};
const RAMP_IN = 0.15;           // s, clip -> pose blend
const RAMP_OUT = 0.4;           // s, the held last pose -> clip blend after the joints drop out
const RESET_AFTER = RAMP_OUT;   // s without pose: restart the EMAs

// ---- loading -------------------------------------------------------------------------------
// provider x -> scene x, provider y -> -scene z (both scaled onto the 105 m pitch), z up -> y
export async function loadPoseFile(url, scale = 1, onStatus = () => {}) {
  onStatus('fetching pose data');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`pose fetch ${res.status} for ${url}`);
  const [peek, body] = res.body.tee();
  const rd = peek.getReader(); const { value } = await rd.read(); rd.cancel();
  const gz = value && value[0] === 0x1f && value[1] === 0x8b;
  const text = await new Response(gz ? body.pipeThrough(new DecompressionStream('gzip')) : body).text();
  onStatus('parsing pose data');
  const frames = new Map();                 // pose frame id -> Map(player_id -> Float32Array(29*3))
  let nObs = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const f = JSON.parse(line);
    const perPlayer = new Map();
    for (const p of f.player_data || []) {
      if (!p.joints) continue;
      const a = new Float32Array(NJ * 3).fill(NaN);
      for (const [name, j] of Object.entries(p.joints)) {
        const i = JI[name];
        if (i === undefined || !j || !j.xyz) continue;
        a[i * 3] = j.xyz[0] * scale; a[i * 3 + 1] = j.xyz[2]; a[i * 3 + 2] = -j.xyz[1] * scale;
        nObs++;
      }
      perPlayer.set(p.player_id, a);
    }
    frames.set(f.frame, perPlayer);
  }
  const ids = [...frames.keys()].sort((a, b) => a - b);
  onStatus(`pose: ${ids.length} frames, ${nObs} joints`);
  return { frames, first: ids[0], last: ids[ids.length - 1], players: new Set([...frames.values()].flatMap(m => [...m.keys()])) };
}

// ---- sources: where the frames come from ---------------------------------------------------
// frame(p) gives Map(player_id -> joints) for pose frame p, or undefined;
// ensure(p) hears the playhead every frame; ready(p): is p loaded
// a whole file in memory: the sample, or ?pose=<url>
class MemorySource {
  constructor(data) {
    this.frames = data.frames; this.first = data.first; this.last = data.last; this.players = data.players;
    this.kind = 'file';
  }
  frame(p) { return this.frames.get(p); }
  window() { return this.frames; }           // it is all here
  ensure() {}
  ready() { return true; }
}
// the match's cache in OPFS (pose-store.js), read by window: BLOCK frames
// from a quarter-block behind the playhead, read again once it comes within
// MARGIN of the window's end or leaves the window (a seek). One read at a
// time; until it lands the frames are simply not there, and the poses blend
// in when they arrive.
const BLOCK = 1000, MARGIN = 250;          // pose frames: 40 s and 10 s
class StoreSource {
  constructor(store) {
    this.store = store; this.first = store.meta.first; this.last = store.meta.last;
    this.players = new Set(store.meta.players);
    this.kind = 'cache';
    this.cache = new Map(); this.lo = Infinity; this.hi = -Infinity;    // frames in [lo, hi] are loaded
    this.pending = null; this.reads = 0;
  }
  frame(p) { return this.cache.get(p); }
  window(from, to) {                         // a read of its own, apart from the playhead's
    from = Math.max(this.first, from); to = Math.min(this.last, to);
    return to < from ? new Map() : this.store.read(from, to);
  }
  ready(p) { return p >= this.lo && p + 1 <= this.hi; }
  ensure(p) {
    if (this.pending || !Number.isFinite(p)) return;
    if (p >= this.lo && p <= this.hi - MARGIN) return;
    const from = Math.max(this.first, Math.floor(p) - (BLOCK >> 2));
    const to = Math.min(this.last, from + BLOCK);
    this.pending = this.store.read(from, to).then(m => {
      this.cache = m; this.reads++;
      this.lo = from <= this.first ? -Infinity : from;   // nothing lies before the file's first frame
      this.hi = to >= this.last ? Infinity : to;         // or after its last
    }, e => console.warn('[pose] cache read failed', e)).finally(() => { this.pending = null; });
  }
}

// ---- anatomical frames -------------------------------------------------------------------
const tmpA = new THREE.Vector3(), tmpB = new THREE.Vector3(), tmpC = new THREE.Vector3();
const tmpQ = new THREE.Quaternion(), tmpQ2 = new THREE.Quaternion();
const sub = (a, b) => new THREE.Vector3().subVectors(a, b);
const mid = (a, b) => new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5);

// hinge normal of a two-segment limb (upper: root->joint, lower: joint->end).
// When the limb is straight the normal is undefined, so it blends into the
// anatomical default (bend toward `bendDir`), and a measured normal pointing
// against that default is flipped (the joint does not bend backwards).
function hingeNormal(root, joint, end, bendDir) {
  const u = sub(root, joint), l = sub(end, joint);
  const ref = new THREE.Vector3().crossVectors(u, bendDir).normalize();
  const n = new THREE.Vector3().crossVectors(u, l);
  const bend = Math.PI - u.angleTo(l);                       // 0 = straight
  if (n.lengthSq() < 1e-10) return ref;
  n.normalize();
  if (n.dot(ref) < 0) n.negate();
  const w = THREE.MathUtils.smoothstep(bend, 0.14, 0.35);     // 8..20 deg
  return n.multiplyScalar(w).addScaledVector(ref, 1 - w).normalize();
}

// derived points and axes from the 29 joints (or the natural-pose stand-ins)
export function derive(L) {
  L.earMid = mid(L.lEar, L.rEar);
  L.lateral = sub(L.lHip, L.rHip).normalize();                              // to the player's left
  L.up = sub(L.neck, L.midHip).normalize();
  L.fwd = new THREE.Vector3().crossVectors(L.lateral, L.up).normalize();   // faces +z in the natural pose
  L.back = L.fwd.clone().negate();
  L.headFwd = sub(L.nose, L.earMid);
  L.headLat = sub(L.lEar, L.rEar);
  L.headUp = new THREE.Vector3().crossVectors(L.headFwd, L.headLat).normalize();
  for (const s of ['l', 'r']) {
    L[s + 'ElbowN'] = hingeNormal(L[s + 'Shoulder'], L[s + 'Elbow'], L[s + 'Wrist'], L.fwd);
    L[s + 'KneeN'] = hingeNormal(L[s + 'Hip'], L[s + 'Knee'], L[s + 'Ankle'], L.back);
    L[s + 'ToeMid'] = mid(L[s + 'BigToe'], L[s + 'SmallToe']);
  }
  return L;
}

// bone -> [primary axis, secondary axis] in the pose's frame
export const SPEC = {
  body:   L => [sub(L.neck, L.midHip), L.lateral],
  middle: L => [sub(L.neck, L.midHip), sub(L.lShoulder, L.rShoulder)],
  neck:   L => [sub(L.earMid, L.neck), sub(L.lShoulder, L.rShoulder)],
  head:   L => [L.headUp, L.headLat],
};
for (const [s, S] of [['l', 'left'], ['r', 'right']]) {
  SPEC[S + '_shoulder'] = L => [sub(L[s + 'Elbow'], L[s + 'Shoulder']), L[s + 'ElbowN']];
  SPEC[S + '_elbow']    = L => [sub(L[s + 'Wrist'], L[s + 'Elbow']), L[s + 'ElbowN']];
  SPEC[S + '_thigh']    = L => [sub(L[s + 'Knee'], L[s + 'Hip']), L[s + 'KneeN']];
  SPEC[S + '_knee']     = L => [sub(L[s + 'Ankle'], L[s + 'Knee']), L[s + 'KneeN']];
  SPEC[S + '_ankle']    = L => [sub(L[s + 'ToeMid'], L[s + 'Heel']), sub(L[s + 'SmallToe'], L[s + 'BigToe'])];
}
export const ORDER = ['body', 'middle', 'neck', 'head', 'left_shoulder', 'left_elbow', 'right_shoulder', 'right_elbow',
               'left_thigh', 'left_knee', 'left_ankle', 'right_thigh', 'right_knee', 'right_ankle'];

export function basis(a1, a2) {
  const e1 = a1.clone().normalize();
  const e3 = new THREE.Vector3().crossVectors(e1, a2).normalize();
  const e2 = new THREE.Vector3().crossVectors(e3, e1);
  return new THREE.Matrix4().makeBasis(e1, e2, e3);
}

// the natural standing pose as a landmark set, named like the joints
export function naturalLandmarks() {
  const v = a => new THREE.Vector3().fromArray(a);
  const J = NAT.joints, M = NAT.landmarks;
  const L = {
    nose: v(M.nose), lEye: v(M.left_eye), rEye: v(M.right_eye), lEar: v(M.left_ear), rEar: v(M.right_ear),
    lShoulder: v(J.left_shoulder), rShoulder: v(J.right_shoulder), lElbow: v(J.left_elbow), rElbow: v(J.right_elbow),
    lWrist: v(M.left_wrist), rWrist: v(M.right_wrist),
    lHip: v(J.left_thigh), rHip: v(J.right_thigh), lKnee: v(J.left_knee), rKnee: v(J.right_knee),
    lAnkle: v(J.left_ankle), rAnkle: v(J.right_ankle),
    lHeel: v(M.left_heel), rHeel: v(M.right_heel), lBigToe: v(M.left_bigToe), rBigToe: v(M.right_bigToe),
    lSmallToe: v(M.left_smallToe), rSmallToe: v(M.right_smallToe),
  };
  L.midHip = mid(L.lHip, L.rHip);
  L.neck = mid(L.lShoulder, L.rShoulder).add(new THREE.Vector3(0, 0.034, 0));   // SkillCorner's neck: 3 cm above the shoulder line
  return derive(L);
}

// ---- the retargeter ------------------------------------------------------------------------
// makeRetarget(restBones) -> { natL, natF, natW, world(L, W) }: the natural
// pose's anatomical frames and bone world rotations for this skeleton, and
// world(L, W), which writes into W the world rotation of every bone whose
// axes the landmarks L give (the others are left as they were), parents
// first. Shared by the pose driver and the mined clips (mined.js).
export function makeRetarget(restBones) {
  const natL = naturalLandmarks(), natF = {}, natW = {};
  for (const name of ORDER) {
    const [a1, a2] = SPEC[name](natL);
    natF[name] = basis(a1, a2);
    const qD = new THREE.Quaternion().fromArray(NAT.bones[name].restToNatural);
    natW[name] = qD.clone().multiply(restBones[name].quat);     // world rotation of the bone in the natural pose
  }
  const R = new THREE.Matrix4(), Fn = new THREE.Matrix4();
  function world(L, W = {}) {
    for (const name of ORDER) {
      const [a1, a2] = SPEC[name](L);
      if (a1.lengthSq() < 1e-8 || a2.lengthSq() < 1e-8 || isNaN(a1.x) || isNaN(a2.x)) continue;
      const Ft = basis(a1, a2);
      Fn.copy(natF[name]).transpose();
      R.multiplyMatrices(Ft, Fn);
      W[name] = new THREE.Quaternion().setFromRotationMatrix(R).multiply(natW[name]);
    }
    return W;
  }
  return { natL, natF, natW, world };
}
export const boneParent = name => NAT.bones[name].parent;

// ---- how far a neck goes -------------------------------------------------------------------
// The nose and ears are a hand's width apart, so an error of a few cm in one
// of them turns the head a long way: the data has chins inside chests and
// faces past the shoulder. The neck and the head are held to what a neck can
// do on these shoulders, in degrees from the rest pose: tipped forward (at 46
// the model's chin is on its collar), back and to the side, and turned. Up to
// FREE of the way the data is followed as it is, beyond it ever less
const NECK = { front: 30, back: 22, side: 24, turn: 45 };       // the neck's own share
const HEAD = { front: 46, back: 34, side: 36, turn: 78 };       // the head, neck included
const FREE = 0.75;
const Z = new THREE.Vector3(0, 0, 1), limU = new THREE.Vector3(), limS = new THREE.Quaternion(), limT = new THREE.Quaternion();
const ease = (x, max) => (x <= FREE * max ? x : max * (FREE + (1 - FREE) * Math.tanh((x / max - FREE) / (1 - FREE))));
// q: a bone's turn within the trunk's frame (x to the left, y back, z up)
export function limitTurn(q, { front, back, side, turn }) {
  limU.copy(Z).applyQuaternion(q);
  limS.setFromUnitVectors(Z, limU);                              // the tip of its axis...
  limT.copy(limS).invert().multiply(q);                          // ...and the turn about it
  let t = 2 * Math.atan2(limT.z, limT.w) * THREE.MathUtils.RAD2DEG;
  t = t > 180 ? t - 360 : t < -180 ? t + 360 : t;
  const tip = Math.acos(Math.min(1, Math.max(-1, limU.z))) * THREE.MathUtils.RAD2DEG, h = Math.hypot(limU.x, limU.y) || 1;
  const max = 1 / Math.hypot(limU.x / h / side, limU.y / h / (limU.y < 0 ? front : back));
  const tipTo = ease(tip, max), turnTo = Math.sign(t) * ease(Math.abs(t), turn);
  if (tip > 1e-3) limS.slerp(limT.identity(), 1 - tipTo / tip);
  return q.copy(limS).multiply(limT.setFromAxisAngle(Z, turnTo * THREE.MathUtils.DEG2RAD));
}

// ---- the driver ------------------------------------------------------------------------------
export class PoseDriver {
  constructor(viewer, src, { dots = false, test = false, anchor = true } = {}) {
    this.v = viewer; this.src = src; this.test = test;
    this.anchor = anchor || test;                               // a transplanted pose can only live on its player's spot
    this.rt = makeRetarget(viewer.restBones);
    this.natL = this.rt.natL;
    this.state = new Map();                                     // slot -> { sm, lastT, ground, w, bones, ... }
    this.posedNow = new Set();
    this.dots = null; this.dotsMesh = null;                      // joint spheres, behind the bar's "pose" switch
    if (dots) this.setDots(true);
    this.clock = 0;
    this.hold = null;                                           // a pose frame to freeze on (debugging)
    this.stats = { frames: 0, posed: 0 };
  }

  bonesOf(pl) {
    const m = {};
    pl.rig.traverse(o => { if (o.isBone) m[o.name] = o; });
    return m;
  }

  // joints for player pid at pose frame p (float): interpolate the neighbours
  sample(pid, p) {
    const p0 = Math.floor(p), t = p - p0;
    const a = this.src.frame(p0)?.get(pid), b = this.src.frame(p0 + 1)?.get(pid);
    if (a && b) { const o = new Float32Array(NJ * 3); for (let i = 0; i < o.length; i++) o[i] = a[i] + (b[i] - a[i]) * t; return o; }
    return a || b || null;
  }

  // the joint spheres (hands, feet, pelvis...) that drive the bones: built on
  // first use, hidden when switched off, so apply() can keep testing this.dots
  setDots(on) {
    if (on) {
      this.dotsMesh ??= new PoseDots(this.v.scene, 32);
      this.dotsMesh.mesh.visible = true;
      this.dots = this.dotsMesh;
    } else if (this.dots) {
      this.dots.mesh.visible = false;
      this.dots = null;
    }
  }

  // is the pose for this tracking frame loaded? Asks for it when it is not
  ready(frameId) {
    if (this.test) return true;
    const p = this.hold ?? frameId * POSE_PER_TRACKING;
    this.src.ensure(p);
    return this.src.ready(p);
  }
  apply(ctx) {
    const { dt, frameId, players, slotByPid } = ctx;
    this.raw = !!ctx.raw;                                        // raw: the joints as the data has them (see the top)
    this.clock += dt;
    const p = this.hold ?? (this.test ? this.src.first + (this.clock * 25) % (this.src.last - this.src.first)
                                      : frameId * POSE_PER_TRACKING);
    this.src.ensure(p);
    this.posedNow.clear();
    this.lastFrameId = frameId; this.lastPoseFrame = p;
    this.stats.frames++;
    if (this.dots) this.dots.begin();
    const F0 = this.src.frame(Math.floor(p)), F1 = this.src.frame(Math.floor(p) + 1);
    const pids = new Set([...(F0?.keys() || []), ...(F1?.keys() || [])]);
    let testIdx = 0;
    for (const pid of pids) {
      let pl;
      if (this.test) {            // transplant: the i-th posed player onto the i-th visible player of this match
        const vis = players.filter(q => q.rig.visible);
        pl = vis[testIdx++ % vis.length];
      } else {
        const slot = slotByPid.get(pid);
        pl = slot ? players[slot - 1] : null;
      }
      if (!pl || !pl.rig.visible) continue;
      const raw = this.sample(pid, p);
      if (!raw) continue;
      this.drive(pl, raw, dt, pid, false);
    }
    // joints gone: hold the last pose on the track while the clip blends back
    for (const [slot, st] of this.state) {
      if (this.posedNow.has(slot) || st.w <= 0 || !st.sm) continue;
      const pl = players[slot - 1];
      if (!pl || !pl.rig.visible) { st.w = 0; st.bones.body.position.copy(st.restPos); syncMixer(pl, st); continue; }
      this.drive(pl, null, dt, st.pid, true);
    }
    if (this.dots) this.dots.end();
  }

  drive(pl, raw, dt, pid, held) {
    let st = this.state.get(pl.slot);
    if (!st) {
      const bones = this.bonesOf(pl);
      // the root's position as the clip leaves it: the clips never move a
      // bone's position (their root motion rides the player node above), so
      // this is where it goes back when the pose lets go. lowest: the lowest
      // contact point's height after grounding (tests read it)
      st = { sm: null, lastT: -1e9, ground: 0, w: 0, bones, W: {}, clipQ: {},
             restPos: bones.body.position.clone(), lowest: NaN };
      for (const name of ORDER) st.clipQ[name] = new THREE.Quaternion();
      this.state.set(pl.slot, st);
      // the body's bounding sphere was measured in a clip pose around the rig
      // origin; a posed body can leave it (dives, jumps), so never cull it
      pl.rig.traverse(o => { if (o.isSkinnedMesh) o.frustumCulled = false; });
    }
    if (held) {
      st.w = this.raw ? 0 : Math.max(0, st.w - dt / RAMP_OUT);
      if (st.w <= 0) { st.bones.body.position.copy(st.restPos); return; }   // the clip has the body back
    } else {
      // EMA the joints; restart after a gap (once the old pose has blended out)
      if (this.raw) { st.sm = Float32Array.from(raw); st.ground = 0; st.groundInit = false; }
      else if (!st.sm || this.clock - st.lastT > RESET_AFTER) { st.sm = Float32Array.from(raw); st.groundInit = false; st.w = 0; }
      else {
        const a = 1 - Math.exp(-dt / SMOOTH_TAU);
        for (let i = 0; i < raw.length; i++) if (!isNaN(raw[i])) st.sm[i] += (raw[i] - st.sm[i]) * a;
      }
      st.lastT = this.clock; st.pid = pid;
      st.w = this.raw ? 1 : Math.min(1, st.w + dt / RAMP_IN);
    }
    const L = {};
    for (let i = 0; i < NJ; i++) L[JOINTS[i]] = new THREE.Vector3(st.sm[i * 3], st.sm[i * 3 + 1], st.sm[i * 3 + 2]);
    for (const k of ['midHip', 'neck', 'lHip', 'rHip', 'lShoulder', 'rShoulder', 'lEar', 'rEar', 'nose']) if (isNaN(L[k].x)) return;
    for (const k of JOINTS) L[k].y += st.ground;     // last frame's grounding, refined below
    if (this.anchor && !this.raw) {                   // mid-hip over the tracked position
      const dx = pl.rig.position.x - L.midHip.x, dz = pl.rig.position.z - L.midHip.z;
      for (const k of JOINTS) { L[k].x += dx; L[k].z += dz; }
    }
    derive(L);
    st.L = L;        // the landmarks as laid on the body, for whoever reads them (gaze.js reads the head)
    if (this.dots) this.dots.add(L);

    // retarget, parents first; the clip's locals are kept for the blend. A
    // bone whose axes the joints do not give keeps the clip's rotation, its
    // world rotation from the last frame standing in for its children
    pl.rig.updateMatrixWorld(true);
    const root = st.bones.body;
    const parentQ = root.parent.getWorldQuaternion(new THREE.Quaternion());
    for (const name of ORDER) if (st.bones[name]) st.clipQ[name].copy(st.bones[name].quaternion);
    const got = this.rt.world(L, {});
    if (!this.raw && got.middle) for (const [name, range] of [['neck', NECK], ['head', HEAD]]) {
      if (!got[name]) continue;
      tmpQ.copy(got.middle).invert().multiply(got[name]);
      got[name].copy(got.middle).multiply(limitTurn(tmpQ, range));
    }
    for (const name of ORDER) {
      const bone = st.bones[name], W = got[name];
      if (!bone || !W) continue;
      st.W[name] = W;
      const pq = boneParent(name) ? st.W[boneParent(name)] : parentQ;
      bone.quaternion.copy(pq).invert().multiply(W);
    }
    // the pelvis sits on the mid-hip, then the whole body is grounded: its
    // lowest point that can meet the turf (CONTACTS, and the hands) goes
    // onto it. Under the turf it is lifted at once — the data's feet dip
    // well below it, a kneeling keeper's knees further — and above it the
    // body settles through the slow EMA, so a jump still lifts and the
    // data's height noise does not shake the body. L carries last frame's
    // offset, so the root moves by this frame's change
    root.position.copy(root.parent.worldToLocal(tmpC.copy(L.midHip)));
    pl.rig.updateMatrixWorld(true);
    let low = Infinity;
    for (const [name, pad] of CONTACTS) {
      const b = st.bones[name];
      if (!b) continue;
      const hull = HULLS[name];
      if (hull) {                                      // the part's hull, as the bone is turned
        b.getWorldPosition(tmpB);
        tmpQ.copy(b.getWorldQuaternion(tmpQ)).multiply(tmpQ2.copy(this.rt.natW[name]).invert());
        for (const o of hull) low = Math.min(low, tmpA.copy(o).applyQuaternion(tmpQ).add(tmpB).y);
      } else low = Math.min(low, b.getWorldPosition(tmpA).y - pad);
    }
    for (const name of ['left_elbow', 'right_elbow']) {
      const b = st.bones[name];
      if (!b) continue;
      b.getWorldPosition(tmpA).addScaledVector(tmpB.set(0, 0, -1).applyQuaternion(b.getWorldQuaternion(tmpQ)), FOREARM);
      low = Math.min(low, tmpA.y - WRIST_PAD);
      tmpA.addScaledVector(tmpB, HAND_END - FOREARM);
      low = Math.min(low, tmpA.y - HAND_PAD);
    }
    if (this.raw) st.lowest = low;
    else if (low < Infinity) {
      const prev = st.ground, want = prev - low;
      if (!st.groundInit || want > prev) { st.ground = want; st.groundInit = true; }
      else st.ground += (want - prev) * (1 - Math.exp(-dt / GROUND_TAU));
      st.lowest = low + st.ground - prev;
      tmpC.copy(L.midHip); tmpC.y += st.ground - prev;
      root.position.copy(root.parent.worldToLocal(tmpC));
    }
    // blend with the clip pose the mixer left in the bones
    if (st.w < 1) {
      for (const name of ORDER) {
        const bone = st.bones[name];
        if (!bone) continue;
        tmpQ.copy(bone.quaternion);
        bone.quaternion.copy(st.clipQ[name]).slerp(tmpQ, st.w);
      }
      tmpC.copy(root.position);
      root.position.lerpVectors(st.restPos, tmpC, st.w);
    }
    this.posedNow.add(pl.slot);
    this.stats.posed++;
    syncMixer(pl, st);
  }
}

// The mixer writes a bone only when the clip's value for it changed since
// its last write (PropertyMixer.apply compares the two accumulators). After
// the pose has moved a bone, a static clip — hold, an idle — would never
// write it again, and the player would keep the last pose for as long as
// that clip plays. So after every pose write the mixer's "last written"
// record of each driven bone is set to the bone's value as the pose left it:
// the next clip value that differs from it is written, as it should be.
function syncMixer(pl, st) {
  const mx = pl?.mixer;
  if (!mx) return;
  if (st.nb !== mx._bindings.length) {
    st.nb = mx._bindings.length; st.pm = [];
    const driven = new Set(Object.values(st.bones));
    for (const pm of mx._bindings) {
      const b = pm.binding, prop = b.parsedPath?.propertyName;
      if ((prop === 'quaternion' || prop === 'position') && driven.has(b.targetObject ?? b.node)) st.pm.push(pm);
    }
  }
  for (const pm of st.pm) {
    const n = pm.valueSize, buf = pm.buffer;
    pm.binding.getValue(buf, n); pm.binding.getValue(buf, 2 * n);
  }
}

// ---- debug dots: the smoothed, grounded joints that drive the bones -------------------------
const DOT_COLOR = {};
for (const j of JOINTS) {
  DOT_COLOR[j] = /Eye|Ear|nose/.test(j) ? 0xffd34d : /Shoulder|Elbow|Wrist|Thumb|Pinky/.test(j) ? 0x4dd2ff
               : /Hip|Knee|Ankle|Heel|Toe/.test(j) ? 0xff5ccf : 0xffffff;
}
class PoseDots {
  constructor(scene, maxPlayers) {
    const geo = new THREE.SphereGeometry(0.025, 8, 6);
    const mat = new THREE.MeshBasicMaterial({ depthTest: false, transparent: true, opacity: 0.95 });
    this.mesh = new THREE.InstancedMesh(geo, mat, maxPlayers * NJ);
    this.mesh.renderOrder = 999; this.mesh.frustumCulled = false;
    this.m = new THREE.Matrix4(); this.c = new THREE.Color();
    scene.add(this.mesh);
  }
  begin() { this.n = 0; }
  add(L) {
    for (const j of JOINTS) {
      const p = L[j];
      if (!p || isNaN(p.x) || this.n >= this.mesh.count) continue;
      this.m.makeTranslation(p.x, p.y, p.z);
      this.mesh.setMatrixAt(this.n, this.m);
      this.mesh.setColorAt(this.n, this.c.set(DOT_COLOR[j]));
      this.n++;
    }
  }
  end() {
    this.m.makeScale(0, 0, 0);
    for (let i = this.n; i < this.mesh.count; i++) this.mesh.setMatrixAt(i, this.m);
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }
}

// ---- entry point -----------------------------------------------------------------------------
// matchId: the match's converted pose cache (the landing page writes it);
// else url, a pose file loaded whole (the bundled sample by default)
// ---- the throw-in release, read off the thrower --------------------------------------------
// The ball tracker names a throw-in's release late: the viewer's release
// frame (a throw's seq) is the ball's first tracked flight sample, and in
// most clean throws the thrower's hands have opened a tenth to a third of a
// second before it (of 10 posed holds in the sample match, 6 were already
// down at that frame). For a posed thrower the release is read off the body
// instead. The hold is the last stretch of HOLD_MIN frames or more with
// both wrists above the nose that ends by HOLD_LATE after the tracked
// flight starts; the release is its last frame. A hold that outlasts the
// tracked flight keeps the tracker's frame, and so does one that ends more
// than HOLD_EARLY before it: the two then disagree about more than a
// detection lag. A refined throw gets seqR, the release on the timeline
// (fractional), and hand, the wrists' midpoint then: about the mid-hip in x
// and z, since the viewer stands the body on its tracked spot, at the pose's
// own height, for the ball to leave from (the viewer's throw glue).
const HOLD_MIN = 5, HOLD_LATE = 12, HOLD_EARLY = 12, HOLD_LOOK = 75;   // pose frames: 0.2 s, 0.5 s, 0.5 s, 3 s
async function refineThrows(viewer, src) {
  const pidOf = new Map([...viewer.slotByPid].map(([pid, slot]) => [slot, pid]));
  const nose = JI.nose * 3, lw = JI.lWrist * 3, rw = JI.rWrist * 3, hip = JI.midHip * 3;
  let n = 0, seen = 0;
  for (const arr of viewer.throwsBySlot.values()) for (const t of arr) {
    const pid = pidOf.get(t.slot);
    if (pid === undefined || !(t.fid >= 0)) continue;
    const fb = Math.round(t.fid * POSE_PER_TRACKING);
    const frames = await src.window(fb - HOLD_LOOK, fb + HOLD_LATE);
    const at = f => frames.get(f)?.get(pid);
    seen++;
    let run = 0, end = -1;
    for (let f = fb - HOLD_LOOK; f <= fb + HOLD_LATE; f++) {
      const a = at(f);
      run = a && a[lw + 1] > a[nose + 1] && a[rw + 1] > a[nose + 1] ? run + 1 : 0;
      if (run >= HOLD_MIN) end = f;
    }
    if (end < 0 || end >= fb || fb - end > HOLD_EARLY) continue;
    const h = { x: 0, y: 0, z: 0 }; let k = 0;
    for (let f = end - 2; f <= end; f++) {          // the wrists are the noisiest joints: 3 frames
      const a = at(f); if (!a) continue;
      const x = (a[lw] + a[rw]) / 2 - a[hip], y = (a[lw + 1] + a[rw + 1]) / 2, z = (a[lw + 2] + a[rw + 2]) / 2 - a[hip + 2];
      if (isNaN(x + y + z)) continue;
      h.x += x; h.y += y; h.z += z; k++;
    }
    if (!k) continue;
    t.seqR = t.seq - (fb - end) / POSE_PER_TRACKING;
    t.hand = { x: h.x / k, y: h.y / k, z: h.z / k };
    n++;
  }
  console.log(`[pose] throw-ins: ${n} of ${seen} releases read off the thrower's hands`);
}

export async function startPose(viewer, { url = null, matchId = null, scale = 1, dots = false, test = false, anchor = true,
                                           onStatus = s => console.log('[pose]', s) } = {}) {
  let src;
  if (matchId) {
    onStatus('opening the cached pose data');
    const store = await openPoseStore(matchId, scale);
    src = new StoreSource(store);
    onStatus(`pose cache: ${store.meta.records} poses over ${store.indexed} frames, ${(store.bytes / 1048576).toFixed(1)} MB`);
  } else src = new MemorySource(await loadPoseFile(url || SAMPLE_URL, scale, onStatus));
  const driver = new PoseDriver(viewer, src, { dots, test, anchor });
  viewer.pose = driver;      // the viewer's loop runs driver.apply(ctx) itself: after the clips, before the ball
  if (anchor && !test) refineThrows(viewer, src).catch(e => console.warn('[pose] throw-in release', e));
  onStatus(`pose driver on (${src.kind}): frames ${src.first}..${src.last} (tracking ${(src.first / POSE_PER_TRACKING).toFixed(0)}..${(src.last / POSE_PER_TRACKING).toFixed(0)}), ${src.players.size} players${test ? ', TEST transplant' : ''}`);
  return driver;
}
