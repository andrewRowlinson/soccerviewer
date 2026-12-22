"""Render the spectators' atlas, match/assets/crowd.png, from the player body.

    blender -b player_fit.blend -P render_crowd.py -- out.png

16 figures (8 x 2 cells, 0.76 x 2.2 m each), 12 seated and 4 standing, seen
from the front and a little above. The channels are data, not colour: the
stadium shader dyes each spectator separately.
    R  shading of a white figure      G  clothing above the waist
    B  skin                           A  coverage
player_fit.blend (soccerviewer-assets, makehuman/) is only read, never saved.
"""
import bpy, json, math, os, sys, tempfile
import numpy as np
from mathutils import Matrix, Vector

OUT = sys.argv[sys.argv.index('--') + 1]
CW, CH, COLS, ROWS, PX = 0.76, 2.2, 8, 2, 96 / 0.76
sc = bpy.context.scene
player = bpy.data.objects['player']
NAT = {k: Matrix(v) for k, v in json.loads(player['sv_D']).items()}
J = {k: Vector(v) for k, v in json.loads(player['sv_J']).items()}
for ob in list(sc.objects):
    ob.hide_render = True


def rot(joint, axis, deg):
    c = Matrix.Translation(J[joint])
    return c @ Matrix.Rotation(math.radians(deg), 4, axis) @ c.inverted()


def pose(thigh=0, knee=0, arm=(0, 0), out=(0, 0), elbow=(0, 0), turn=0, lean=0):
    """Per-bone matrices over the natural pose. Front is -y; arm, elbow and
    thigh swing forward, out lifts the arm sideways; pairs are left, right."""
    M = {k: Matrix.Identity(4) for k in NAT}
    M['middle'] = rot('middle', 'X', lean)
    M['neck'] = M['middle'] @ rot('neck', 'Z', turn)
    if 'head' in M:
        M['head'] = M['neck']
    for i, s in enumerate(('left', 'right')):
        side = 1 if J[s + '_shoulder'].x > 0 else -1
        sh = M['middle'] @ rot(s + '_shoulder', 'X', -arm[i]) @ rot(s + '_shoulder', 'Y', -side * out[i])
        M[s + '_shoulder'] = sh
        M[s + '_elbow'] = sh @ rot(s + '_elbow', 'X', -elbow[i])
        th = rot(s + '_thigh', 'X', -thigh)
        M[s + '_thigh'] = th
        M[s + '_knee'] = M[s + '_ankle'] = th @ rot(s + '_knee', 'X', knee)
    return M


sit = dict(thigh=82, knee=80)
POSES = [
    dict(sit, arm=(38, 38), out=(-38, -38), elbow=(38, 38)),
    dict(sit, arm=(30, 34), out=(-42, -42), elbow=(60, 55), turn=18),
    dict(sit, arm=(45, 45), out=(-44, -44), elbow=(85, 85), lean=8),
    dict(sit, arm=(35, 40), out=(-40, -34), elbow=(40, 110), turn=-15),
    dict(sit, arm=(52, 52), out=(-48, -48), elbow=(70, 70), lean=12),
    dict(sit, arm=(20, 20), out=(-36, -36), elbow=(60, 60), turn=-22),
    dict(sit, arm=(40, 36), out=(-38, -40), elbow=(30, 45), turn=10, lean=5),
    dict(sit, arm=(160, 38), out=(-46, -38), elbow=(15, 38)),
    dict(sit, arm=(34, 34), out=(-39, -39), elbow=(48, 48), turn=25),
    dict(sit, arm=(48, 48), out=(-50, -50), elbow=(95, 95)),
    dict(sit, arm=(155, 155), out=(-44, -44), elbow=(20, 20)),
    dict(sit, arm=(36, 42), out=(-42, -36), elbow=(52, 36), turn=-8, lean=9),
    dict(arm=(5, 5), out=(-46, -46), elbow=(15, 15)),
    dict(arm=(45, 45), out=(-48, -48), elbow=(80, 80), turn=12),
    dict(arm=(160, 160), out=(-44, -44), elbow=(12, 12)),
    dict(arm=(8, 158), out=(-44, -46), elbow=(20, 20), turn=-12),
]


def flat(name, rgb):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    t = m.node_tree
    t.nodes.clear()
    e, o = t.nodes.new('ShaderNodeEmission'), t.nodes.new('ShaderNodeOutputMaterial')
    e.inputs[0].default_value = (*rgb, 1)
    t.links.new(e.outputs[0], o.inputs[0])
    return m


clay = bpy.data.materials.new('clay')
clay.use_nodes = True
clay.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = (0.8, 0.8, 0.8, 1)
clay.node_tree.nodes['Principled BSDF'].inputs['Roughness'].default_value = 1
IDS = [flat('cloth', (0, 1, 0)), flat('skin_id', (0, 0, 1)), flat('other', (0, 0, 0))]

parts = []
for n in ('fit_body', 'fit_kit', 'fit_hair', 'fit_boots', 'fit_eyes'):
    ob = bpy.data.objects[n]
    names = {g.index: g.name for g in ob.vertex_groups}
    N = len(ob.data.vertices)
    co = np.ones((N, 4))
    W = {k: np.zeros(N) for k in NAT}
    for i, v in enumerate(ob.data.vertices):
        co[i, :3] = v.co
        for g in v.groups:
            if names[g.group] in W:
                W[names[g.group]][i] += g.weight
    tot = np.maximum(sum(W.values()), 1e-6)
    parts.append((n, ob.data, co, {k: w / tot for k, w in W.items()}))


def skin(co, W, mats):
    out = np.zeros_like(co)
    for k, w in W.items():
        if w.any():
            out += w[:, None] * (co @ np.array(mats[k]).T)
    return out


el = math.radians(12)
figures = []
for i, p in enumerate(POSES):
    mats = {k: m @ NAT[k] for k, m in pose(**p).items()}
    cx = (i % COLS + 0.5) * CW
    cell = Vector((cx, 0, (ROWS - 1 - i // COLS) * CH + 0.21))   # toes, nearer the camera, drop below the heel line
    seated = p.get('thigh', 0) > 0
    drop = J['left_thigh'].z - 0.50 if seated else 0.0
    sleeves = i % 3 != 0
    for n, me, co, W in parts:
        xyz = skin(co, W, mats)[:, :3]
        xyz[:, 2] -= drop
        new = me.copy()
        new.vertices.foreach_set('co', xyz.astype(np.float32).ravel())
        # which channel each face belongs to
        idx = np.zeros(len(me.polygons), dtype=np.int32)
        arm = sum(W[b] for b in ('left_elbow', 'right_elbow'))
        up = sum(W[b] for b in ('left_shoulder', 'right_shoulder'))
        leg = sum(W[b] for b in W if b.split('_')[-1] in ('thigh', 'knee', 'ankle'))
        nat = skin(co, W, NAT)[:, :3]
        hand = np.zeros(len(co), dtype=bool)
        for s in ('left', 'right'):
            d = np.linalg.norm(nat - np.array(J[s + '_elbow']), axis=1)
            hand |= (W[s + '_elbow'] > 0.5) & (d > 0.25)
        for f in me.polygons:
            v = f.vertices[0]
            if n == 'fit_body':
                cloth = sleeves and (arm[v] + up[v]) > 0.5 and not hand[v]
                idx[f.index] = 0 if cloth else 2 if leg[v] > 0.4 else 1
            elif n == 'fit_kit':
                low = 1 - me.uv_layers.active.data[f.loop_start].uv.y > 0.397   # shorts, socks
                idx[f.index] = 2 if low else 0
            else:
                idx[f.index] = 2
        new.materials.clear()
        for m in IDS:
            new.materials.append(m)
        new.polygons.foreach_set('material_index', idx)
        new.polygons.foreach_set('use_smooth', [True] * len(idx))
        ob = bpy.data.objects.new('fan', new)
        ob.location = cell
        sc.collection.objects.link(ob)
        figures.append(ob)

# orthographic, tipped down 12 degrees (a cell is then 2.2 cos 12 m of picture)
cam = bpy.data.objects.new('fan_cam', bpy.data.cameras.new('fan_cam'))
sc.collection.objects.link(cam)
sc.camera = cam
cam.data.type, cam.data.ortho_scale = 'ORTHO', COLS * CW
cam.rotation_euler = (math.pi / 2 - el, 0, 0)
mid = Vector((COLS * CW / 2, 0, ROWS * CH / 2 * 1.0))
cam.location = mid + cam.rotation_euler.to_matrix() @ Vector((0, 0, 10))
sc.render.resolution_x, sc.render.resolution_y = round(COLS * CW * PX), round(ROWS * CH * PX * math.cos(el))
sc.render.film_transparent = True
sc.view_settings.view_transform = 'Raw'
for ob in list(sc.objects):
    if ob.type == 'LIGHT':
        ob.hide_render = True
sun = bpy.data.objects.new('fan_sun', bpy.data.lights.new('fan_sun', 'SUN'))
sun.data.energy, sun.data.angle = 1.5, 0.2
sun.rotation_euler = (math.radians(38), math.radians(-22), 0)
sc.collection.objects.link(sun)
w = bpy.data.worlds.new('fan_sky')
w.use_nodes = True
w.node_tree.nodes['Background'].inputs[0].default_value = (0.55, 0.55, 0.55, 1)
sc.world = w
sc.render.engine = 'CYCLES'
sc.cycles.use_denoising = False


def shoot(samples, override):
    bpy.context.view_layer.material_override = override
    sc.cycles.samples = samples
    path = os.path.join(tempfile.gettempdir(), 'crowd_pass.exr')
    sc.render.image_settings.file_format = 'OPEN_EXR'
    sc.render.image_settings.color_mode = 'RGBA'
    sc.render.filepath = path
    bpy.ops.render.render(write_still=True)
    im = bpy.data.images.load(path, check_existing=False)
    a = np.array(im.pixels[:], dtype=np.float32).reshape(im.size[1], im.size[0], 4)
    os.remove(path)
    return a


lit, ids = shoot(64, clay), shoot(16, None)
al = np.maximum(ids[..., 3:], 1e-3)
out = np.concatenate([np.clip(lit[..., :1] / np.maximum(lit[..., 3:], 1e-3), 0, 1),
                      np.clip(ids[..., 1:3] / al, 0, 1), ids[..., 3:]], axis=2)
# spread the shading under the transparent edge so mipmaps do not darken it
bg = out[..., 3] < 0.02
out[bg, :3] = (0.5, 0.5, 0.2)
print('coverage %.2f, mean shade %.2f' % (out[..., 3].mean(), out[~bg, 0].mean()))
img = bpy.data.images.new('crowd', out.shape[1], out.shape[0], alpha=True, float_buffer=True)
img.alpha_mode = 'STRAIGHT'
img.colorspace_settings.name = 'Non-Color'
img.pixels = out.astype(np.float32).ravel().tolist()
# png: webp drops the colour under transparent pixels, which then fringes the
# figures in the mipmaps
sc.render.image_settings.file_format = 'PNG'
sc.render.image_settings.compression = 100
img.save_render(OUT, scene=sc)
print('wrote', OUT, out.shape)
