"""Simulate the kit as cloth and bake its folds into match/assets/kit_folds.webp.

    blender -b dressed.blend -P bake_kit_folds.py -- out.webp [preview.png [cloth.npy]]

cloth.npy keeps the settled cloth: when it exists the simulation is skipped,
so the bake can be adjusted in seconds.

dressed.blend is the scene build_kit_blender.py (the soccerviewer-assets repo,
makehuman/) saves when given a second path: the kit on the body, just before the
skin under it is cut away. It is only read, never saved. The game's kit mesh is a smooth shell; here a finer copy of its shirt
and shorts is cut a few per cent too big, hung on the body in the natural
standing pose and left to settle, and the difference between the settled cloth
and the smooth shell is baked as a tangent-space normal map on the kit atlas.
The mesh and its UVs do not change, so player.glb needs no rebuild.
"""
import bpy, bmesh, json, math, os, sys
import numpy as np
from mathutils import Matrix, noise

argv = sys.argv[sys.argv.index('--') + 1:]
OUT, PREVIEW = argv[0], (argv[1] if len(argv) > 1 else None)
CACHE = argv[2] if len(argv) > 2 else None
SIZE, FRAMES = 1024, 50
EXTRA = 0.085          # how much bigger than the body's shell the cloth is cut

sc = bpy.context.scene
player = bpy.data.objects['player']
NAT = {k: Matrix(v) for k, v in json.loads(player['sv_D']).items()}


def natural_copy(name, new):
    """A free copy of a fitted mesh, moved from the rest crouch to the natural pose."""
    src = bpy.data.objects[name]
    me = src.data.copy()
    names = {g.index: g.name for g in src.vertex_groups}
    for v, s in zip(me.vertices, src.data.vertices):
        m, tot = Matrix(((0.0,) * 4,) * 4), 0.0
        for g in s.groups:
            n = names[g.group]
            if n in NAT and g.weight > 0:
                m = m + NAT[n] * g.weight
                tot += g.weight
        if tot:
            v.co = (m * (1 / tot)) @ s.co
    ob = bpy.data.objects.new(new, me)
    sc.collection.objects.link(ob)
    return ob


def activate(ob):
    bpy.ops.object.select_all(action='DESELECT')
    ob.select_set(True)
    bpy.context.view_layer.objects.active = ob


for ob in list(sc.objects):
    ob.hide_render = True
body = natural_copy('fit_body', 'nat_body')
low = natural_copy('fit_kit', 'nat_kit')
for ob in (body, low):
    ob.data.materials.clear()
    for p in ob.data.polygons:
        p.use_smooth = True

# the cloth: shirt and shorts only (atlas v is stored mirrored: v' = 1 - v)
high = low.copy()
high.data = low.data.copy()
sc.collection.objects.link(high)
bm = bmesh.new()
bm.from_mesh(high.data)
# the shell is split along its texture seams: sewn up, or the cloth parts there
bmesh.ops.remove_doubles(bm, verts=bm.verts[:], dist=2e-4)
uv = bm.loops.layers.uv.active
band = lambda f: 1 - sum(l[uv].uv.y for l in f.loops) / len(f.loops)
bmesh.ops.delete(bm, geom=[f for f in bm.faces if band(f) > 0.567], context='FACES')
shirt = {v for f in bm.faces if band(f) < 0.397 for v in f.verts}
bmesh.ops.subdivide_edges(bm, edges=bm.edges[:], cuts=2, use_grid_fill=True, smooth=0.0)
band_v = {v: band(v.link_faces[0]) for v in bm.verts if v.link_faces}
rim = {v for e in bm.edges if e.is_boundary for v in e.verts}
sh = [v for v in bm.verts if band_v.get(v, 1) < 0.397]
st = [v for v in bm.verts if band_v.get(v, 0) >= 0.397]
top_sh, top_st = max(v.co.z for v in sh), max(v.co.z for v in st)
pin = [0.0] * len(bm.verts)
bm.verts.index_update()
for v in bm.verts:
    if band_v.get(v, 1) < 0.397:
        if v in rim and v.co.z > top_sh - 0.10 and abs(v.co.x) < 0.12:
            pin[v.index] = 1.0                      # the collar
    elif v.co.z > top_st - 0.02:
        pin[v.index] = 1.0                          # the waistband
bm.to_mesh(high.data)
bm.free()
vg = high.vertex_groups.new(name='pin')
for i, w in enumerate(pin):
    if w:
        vg.add([i], w, 'REPLACE')
print('cloth: %d verts, %d pinned' % (len(high.data.vertices), sum(pin)))

def simulate():
    # the cloth hangs off the smooth shell itself, drawn in a little: on the
    # bare body it catches on the navel and folds into the chest's furrow
    form = low.copy()
    form.data = low.data.copy()
    sc.collection.objects.link(form)
    form.hide_render = True
    b = bmesh.new()
    b.from_mesh(form.data)
    bmesh.ops.remove_doubles(b, verts=b.verts[:], dist=2e-4)
    b.normal_update()
    for v in b.verts:
        v.co -= v.normal * 0.007
    b.to_mesh(form.data)
    b.free()
    # a symmetric cloth buckles along its symmetry plane: nudge it off
    for v in high.data.vertices:
        v.co += noise.noise_vector(v.co * 9) * 0.004
    activate(form)
    bpy.ops.object.modifier_add(type='COLLISION')
    form.collision.thickness_outer = 0.003
    form.collision.cloth_friction = 2      # slides off the chest rather than bunching on it
    activate(high)
    bpy.ops.object.modifier_add(type='CLOTH')
    c = high.modifiers[-1]
    s = c.settings
    s.quality = 5
    s.mass = 0.15
    s.tension_stiffness = s.compression_stiffness = 20
    s.shear_stiffness = 6
    s.bending_stiffness = 0.12
    s.air_damping = 2
    s.vertex_group_mass = 'pin'
    s.shrink_min = -EXTRA
    s.shrink_max = -EXTRA
    c.collision_settings.distance_min = 0.003
    c.collision_settings.use_self_collision = False
    c.point_cache.frame_start, c.point_cache.frame_end = 1, FRAMES
    for f in range(1, FRAMES + 1):
        sc.frame_set(f)
    dg = bpy.context.evaluated_depsgraph_get()
    me = bpy.data.meshes.new_from_object(high.evaluated_get(dg))
    co = np.empty(len(me.vertices) * 3, dtype=np.float32)
    me.vertices.foreach_get('co', co)
    return co


if CACHE and os.path.exists(CACHE):
    co = np.load(CACHE)
else:
    co = simulate()
    if CACHE:
        np.save(CACHE, co)
settled = high.data
settled.vertices.foreach_set('co', co)
settled.update()
high.modifiers.clear()
activate(high)
m = high.modifiers.new('s', 'SMOOTH')
m.factor, m.iterations = 0.5, 3
for p in settled.polygons:
    p.use_smooth = True

# ---- bake the settled cloth onto the smooth shell ----
img = bpy.data.images.new('folds', SIZE, SIZE, alpha=False, float_buffer=False)
img.colorspace_settings.name = 'Non-Color'
mat = bpy.data.materials.new('bake')
mat.use_nodes = True
node = mat.node_tree.nodes.new('ShaderNodeTexImage')
node.image = img
mat.node_tree.nodes.active = node
low.data.materials.append(mat)
high.data.materials.clear()
high.data.materials.append(bpy.data.materials.new('cloth'))
# socks have no cloth over them: bake those faces from the shell itself
sc.render.engine = 'CYCLES'
sc.cycles.samples = 4
body.hide_render = True
for ob in (low, high):
    ob.hide_render = False
activate(high)
low.select_set(True)
bpy.context.view_layer.objects.active = low
b = sc.render.bake
b.use_selected_to_active = True
b.cage_extrusion = 0.035
b.max_ray_distance = 0.09
b.margin = 8
# one garment at a time: the shirt hangs over the shorts, and their rays would
# strike it first
px = {}
whole = high.data
for part in ('shirt', 'shorts'):
    one = whole.copy()
    bm = bmesh.new()
    bm.from_mesh(one)
    uv = bm.loops.layers.uv.active
    bmesh.ops.delete(bm, geom=[f for f in bm.faces if (band(f) < 0.397) != (part == 'shirt')], context='FACES')
    bm.to_mesh(one)
    bm.free()
    high.data = one
    bpy.ops.object.bake(type='NORMAL', normal_space='TANGENT')
    px[part] = np.array(img.pixels[:], dtype=np.float32).reshape(SIZE, SIZE, 4)
high.data = whole
# rays that found no cloth are black: make them flat
row = 1 - (np.arange(SIZE) + 0.5) / SIZE
a = np.where((row < 0.397)[:, None, None], px['shirt'], px['shorts'])
flat = np.array([0.5, 0.5, 1.0])
# (and so are the few that struck a hem edge-on or the far side of a sleeve,
# with a soft border so no seam is left where they were)
bad = a[..., 2] < 0.94
keep = 1.0 - bad.astype(np.float32)
def blur(x, r):
    for ax in (0, 1):
        x = sum(np.roll(x, i, ax) for i in range(-r, r + 1)) / (2 * r + 1)
    return x
keep = np.clip(blur(keep, 7) * 2 - 1, 0, 1)[..., None]
a[..., :3] = np.where(bad[..., None], flat, a[..., :3])
a[..., :3] = blur(a[..., :3] * keep + flat * (1 - keep), 3)

# where two pieces of the atlas meet on the shirt (the sleeve and the body, the
# wrap round the back) the folds do not line up: let them die away before the seam
def seam_fade(near=10, far=30):
    uvs, seen = low.data.uv_layers.active.data, {}
    mask = np.zeros((SIZE, SIZE), dtype=bool)
    for p in low.data.polygons:
        n = len(p.vertices)
        for i in range(n):
            ends = [(tuple(round(c, 4) for c in low.data.vertices[p.vertices[k]].co), np.array(uvs[p.loop_indices[k]].uv)) for k in (i, (i + 1) % n)]
            ends.sort(key=lambda e: e[0])
            seen.setdefault((ends[0][0], ends[1][0]), []).append((ends[0][1], ends[1][1]))
    for sides in seen.values():
        if len(sides) < 2 or max(np.abs(np.subtract(s, sides[0])).max() for s in sides) < 1e-3:
            continue
        for s, e in sides:
            for t in np.linspace(0, 1, max(2, int(np.hypot(*(e - s)) * SIZE * 2))):
                x, y = (s + (e - s) * t) * SIZE
                mask[int(y) % SIZE, int(x) % SIZE] = True
    d = np.full((SIZE, SIZE), float(far), dtype=np.float32)
    for y in range(-far, far + 1):
        for x in range(-far, far + 1):
            r = math.hypot(x, y)
            if r < far:
                d[np.roll(mask, (y, x), (0, 1)) & (d > r)] = r
    t = np.clip((d - near) / (far - near), 0, 1)
    return (t * t * (3 - 2 * t))[..., None]
f = seam_fade()
# the sleeves have a strip of the atlas 50 texels tall between them: too few for a fold,
# which came out as hard lines along the armhole. They stay smooth
rows = 1 - (np.arange(SIZE) + 0.5) / SIZE
f = f * ((rows < 0.335) | (rows > 0.397))[:, None, None]
# and over the nipples, where the cloth catches first: a crease that starts there reads
# as one. (12 cm either side, 11.5 cm under the shoulder joint, standing)
sy = json.loads(player['sv_J'])['left_shoulder'][2] - 0.115
vv, uu = np.mgrid[0:SIZE, 0:SIZE] / SIZE
uvl = low.data.uv_layers.active.data
for sx in (-0.12, 0.12):
    near = [(uvl[l.index].uv[:], low.data.vertices[l.vertex_index].co) for l in low.data.loops]
    near = [(t, c) for t, c in near if c.y < -0.05 and math.hypot(c.x - sx, c.z - sy) < 0.09 and t[1] > 1 - 0.335]
    fit, *_ = np.linalg.lstsq(np.array([(1, *t) for t, _ in near]), np.array([(c.x - sx, c.z - sy) for _, c in near]), rcond=None)
    dx, dz = (fit[0, i] + fit[1, i] * uu + fit[2, i] * vv for i in (0, 1))
    t = np.clip((np.hypot(dx, dz) - 0.03) / 0.05, 0, 1)
    f = f * np.where(vv > 1 - 0.335, 0.12 + 0.88 * t * t * (3 - 2 * t), 1)[..., None]
a[..., :3] = a[..., :3] * f + flat * (1 - f)
v = 1 - (np.arange(SIZE) + 0.5) / SIZE            # row 0 is the bottom
a[v > 0.567, :, :3] = flat
a[..., 3] = 1
print('no-hit or folded-over texels: %.1f %%; mean tilt %.3f' % (100 * bad.mean(), np.abs(a[v < 0.56, :, :2] - 0.5).mean()))
img.pixels = a.ravel().tolist()
img.filepath_raw = OUT
sc.render.image_settings.file_format = 'WEBP'
sc.render.image_settings.quality = 58
sc.render.image_settings.color_mode = 'RGB'
sc.view_settings.view_transform = 'Raw'
img.save_render(OUT, scene=sc)
print('wrote', OUT)

if PREVIEW:
    sc.view_settings.view_transform = 'Standard'
    low.hide_render, body.hide_render = True, False
    sc.render.engine = 'BLENDER_WORKBENCH'
    sc.display.shading.light = 'STUDIO'
    sc.display.shading.show_cavity = False
    sc.render.resolution_x, sc.render.resolution_y = 600, 900
    sc.render.image_settings.file_format = 'PNG'
    cam = bpy.data.objects.new('pv', bpy.data.cameras.new('pv'))
    sc.collection.objects.link(cam)
    sc.camera = cam
    cam.data.type, cam.data.ortho_scale = 'ORTHO', 1.2
    for i, az in enumerate((0, 180, 60)):
        r = math.radians(az)
        cam.location = (3 * math.sin(r), -3 * math.cos(r), 1.1)
        cam.rotation_euler = (math.pi / 2, 0, r)
        sc.render.filepath = PREVIEW.replace('.png', '%d.png' % i)
        bpy.ops.render.render(write_still=True)
