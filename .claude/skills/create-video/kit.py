"""
Blender helpers for a film that is written in code. Blender 5.3.

A film is one Python file that imports this one:

    import os, sys
    sys.path.insert(0, "<repo>/.cursor/skills/create-video")
    import kit

    def build(): ...                       # models, materials, lights
    SHOTS = {"macro": (1, 96, shot_macro)}  # name: (first frame, last frame, camera function)
    kit.main(build, SHOTS)

and runs without a window:

    blender -b --factory-startup --python-exit-code 1 -P film.py -- stills  --out out           # 3 frames of each shot
    blender -b --factory-startup --python-exit-code 1 -P film.py -- preview --out out           # every frame, small and rough
    blender -b --factory-startup --python-exit-code 1 -P film.py -- final   --out out           # every frame, full quality

    --shot NAME[,NAME]   only these shots
    --frames 1,48,96     only these frames
    --samples N  --scale 50  --engine CYCLES|EEVEE   override the preset
    --raw                no lens effects and no contrast look, to compare the grade against

Frames that already exist are skipped in preview and final, so a stopped render
picks up where it was. Delete the frames of a shot you changed, or pass --fresh.
"""
import sys

sys.dont_write_bytecode = True  # a new .pyc inside Blender.app breaks its signature, and macOS then calls it damaged

import argparse
import math
import os
import random
import time

import bpy
from mathutils import Matrix, Vector, noise

SCENE = None  # set by reset()

# ---------------------------------------------------------------- scene


def reset(fps=24, size=(1920, 1080)):
    """An empty scene. Everything after this is yours."""
    global SCENE
    bpy.ops.wm.read_factory_settings(use_empty=True)
    s = SCENE = bpy.context.scene
    s.render.fps = fps
    s.render.resolution_x, s.render.resolution_y = size
    s.world = bpy.data.worlds.new("world")
    background((0, 0, 0), 0)
    s.view_settings.view_transform = "AgX"
    s.view_settings.look = "AgX - Medium High Contrast"
    return s


PRESETS = {  # samples, percent of full size, noise threshold
    "stills": (96, 50, 0.03),
    "preview": (24, 33, 0.1),
    "final": (64, 100, 0.01),
}


def quality(preset="final", engine="CYCLES", samples=None, scale=None):
    s = SCENE
    n, pct, thresh = PRESETS[preset]
    n = samples or n
    s.render.resolution_percentage = scale or pct
    s.render.use_motion_blur = True
    s.render.motion_blur_shutter = 0.5  # 180 degree shutter, the film look
    s.render.use_persistent_data = True  # keep the scene on the GPU between frames
    if engine == "CYCLES":
        s.render.engine = "CYCLES"
        prefs = bpy.context.preferences.addons["cycles"].preferences
        prefs.compute_device_type = "METAL"
        prefs.refresh_devices()
        for d in prefs.devices:
            d.use = d.type == "METAL"
        c = s.cycles
        c.device = "GPU"
        c.samples = n
        c.use_adaptive_sampling = True
        c.adaptive_threshold = thresh
        c.use_animated_seed = True
        c.use_denoising = True
        c.denoiser = "OPENIMAGEDENOISE"
        c.denoising_use_gpu = True
        c.denoising_input_passes = "RGB_ALBEDO_NORMAL"
        c.denoising_prefilter = "ACCURATE" if preset == "final" else "FAST"
        c.sample_clamp_indirect = 10  # kills fireflies, leaves direct highlights alone
        c.max_bounces, c.glossy_bounces, c.transmission_bounces = 12, 6, 10
        c.diffuse_bounces, c.volume_bounces = 4, 1
    else:
        s.render.engine = "BLENDER_EEVEE"
        e = s.eevee
        e.taa_render_samples = n
        e.use_raytracing = True
        e.use_shadows = True
        e.use_volumetric_shadows = True
        e.volumetric_tile_size = "4"


def background(color=(0, 0, 0), strength=1.0):
    nt = SCENE.world.node_tree
    bg = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeBackground"), None)
    if bg is None:
        bg = nt.nodes.new("ShaderNodeBackground")
        out = nt.nodes.new("ShaderNodeOutputWorld")
        nt.links.new(bg.outputs[0], out.inputs[0])
    bg.inputs["Color"].default_value = (*color, 1)
    bg.inputs["Strength"].default_value = strength
    return nt, bg


def sky(elevation=8, rotation=0, strength=0.3, aerosol=1.0, sun_disc=True):
    """Physical sky. A low sun, 2 to 12 degrees, is the one that looks like a film."""
    nt, bg = background((0, 0, 0), strength)
    t = nt.nodes.new("ShaderNodeTexSky")
    t.sky_type = "MULTIPLE_SCATTERING"
    t.sun_elevation, t.sun_rotation = math.radians(elevation), math.radians(rotation)
    t.aerosol_density, t.sun_disc = aerosol, sun_disc
    nt.links.new(t.outputs[0], bg.inputs["Color"])
    return t


def link(ob, parent=None):
    if ob.name not in SCENE.collection.objects:
        SCENE.collection.objects.link(ob)
    if parent:
        ob.parent = parent
    return ob


def empty(name, loc=(0, 0, 0), parent=None):
    ob = bpy.data.objects.new(name, None)
    ob.location = loc
    return link(ob, parent)


# ---------------------------------------------------------------- shapes


def _finish(me, name, mats, loc, parent, smooth_angle):
    for m in mats if isinstance(mats, (list, tuple)) else [mats]:
        if m:
            me.materials.append(m)
    me.shade_smooth()
    if smooth_angle is not None:
        me.set_sharp_from_angle(angle=math.radians(smooth_angle))
    ob = bpy.data.objects.new(name, me)
    ob.location = loc
    return link(ob, parent)


def plate(outlines, thick, bevel, mat, edge_mat=None, name="plate", loc=(0, 0, 0), parent=None, segments=3):
    """
    A flat part cut from an outline, with rounded edges. This is most hard surfaces.
    outlines: closed lists of (x, y). The first is the outside, the rest are holes.
    edge_mat, if given, goes on everything that is not the flat top or bottom.
    """
    cu = bpy.data.curves.new(name, "CURVE")
    cu.dimensions, cu.fill_mode = "2D", "BOTH"
    cu.extrude, cu.bevel_depth, cu.bevel_resolution = max(thick / 2 - bevel, 0), bevel, segments
    cu.offset = -bevel  # keep the outline at its drawn size
    for pts in outlines:
        sp = cu.splines.new("POLY")
        sp.points.add(len(pts) - 1)
        for p, (x, y) in zip(sp.points, pts):
            p.co = (x, y, 0, 1)
        sp.use_cyclic_u = True
    tmp = bpy.data.objects.new(name, cu)
    SCENE.collection.objects.link(tmp)
    me = bpy.data.meshes.new_from_object(tmp.evaluated_get(bpy.context.evaluated_depsgraph_get()))
    bpy.data.objects.remove(tmp)
    bpy.data.curves.remove(cu)
    me.materials.clear()
    ob = _finish(me, name, [mat, edge_mat] if edge_mat else mat, loc, parent, 30)
    if edge_mat:
        for f in ob.data.polygons:
            f.material_index = 0 if abs(f.normal.z) > 0.999 else 1
    return ob


def lathe(profile, mat, name="lathe", loc=(0, 0, 0), parent=None, steps=96, smooth_angle=30):
    """Spin a list of (radius, z) around Z. Screws, bottles, lenses, wheels, columns."""
    verts, faces, n = [], [], len(profile)
    for i in range(steps):
        a = 2 * math.pi * i / steps
        verts += [(r * math.cos(a), r * math.sin(a), z) for r, z in profile]
    for i in range(steps):
        j = (i + 1) % steps
        faces += [(i * n + k, j * n + k, j * n + k + 1, i * n + k + 1) for k in range(n - 1)]
    me = bpy.data.meshes.new(name)
    me.from_pydata(verts, [], faces)
    me.validate()
    import bmesh

    bm = bmesh.new()
    bm.from_mesh(me)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-5)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(me)
    bm.free()
    return _finish(me, name, mat, loc, parent, smooth_angle)


def tube(points, radius, mat, name="tube", loc=(0, 0, 0), parent=None, flat=None, cyclic=False):
    """A wire or pipe through points. flat=(width, height) makes a ribbon instead."""
    cu = bpy.data.curves.new(name, "CURVE")
    cu.dimensions = "3D"
    if flat:
        cu.extrude, cu.bevel_depth, cu.twist_mode = flat[1] / 2, flat[0] / 2, "Z_UP"
    else:
        cu.bevel_depth, cu.bevel_resolution = radius, 4
    sp = cu.splines.new("POLY")
    sp.points.add(len(points) - 1)
    for p, co in zip(sp.points, points):
        p.co = (*co, 1)
    sp.use_cyclic_u, sp.use_smooth = cyclic, True
    if mat:
        cu.materials.append(mat)
    ob = bpy.data.objects.new(name, cu)
    ob.location = loc
    return link(ob, parent)


def text(body, size, mat, font=None, depth=0.02, bevel=0.004, loc=(0, 0, 0), rot=(0, 0, 0), spacing=1.0, parent=None):
    """Type as an object in the scene, so it takes the same light as everything else."""
    cu = bpy.data.curves.new("text", "FONT")
    cu.body, cu.size, cu.extrude, cu.bevel_depth, cu.bevel_resolution = body, size, depth, bevel, 2
    cu.align_x, cu.align_y, cu.space_character = "CENTER", "CENTER", spacing
    if font:
        cu.font = bpy.data.fonts.load(font)
    cu.materials.append(mat)
    ob = bpy.data.objects.new("text", cu)
    ob.location, ob.rotation_euler = loc, rot
    return link(ob, parent)


def scatter(source, count, place, name="scatter"):
    """
    Thousands of copies that cost one. place(i, rng) returns (location, rotation, scale).
    Never repeat one size and one angle. That is what makes a crowd look computed.
    """
    rng = random.Random(name)
    for i in range(count):
        loc, rot, scale = place(i, rng)
        ob = bpy.data.objects.new(f"{name}{i}", source.data)
        ob.location, ob.rotation_euler = loc, rot
        ob.scale = (scale,) * 3 if isinstance(scale, (int, float)) else scale
        SCENE.collection.objects.link(ob)


# ---------------------------------------------------------------- materials


class Mat:
    """
    A Principled material you can keep wiring.

        m = kit.Mat("brass", (0.75, 0.48, 0.18), metal=1, rough=0.25)
        m.vary_roughness(0.15, 0.35, scale=6)
        m.bump(m.noise(scale=300, detail=8), 0.05)
    """

    def __init__(self, name, color=(0.8, 0.8, 0.8), metal=0.0, rough=0.5, **inputs):
        self.mat = bpy.data.materials.new(name)
        self.nt = self.mat.node_tree
        self.bsdf = next(n for n in self.nt.nodes if n.bl_idname == "ShaderNodeBsdfPrincipled")
        self._coord = None
        self._normal = None
        self.set("Base Color", (*color, 1))
        self.set("Metallic", metal)
        self.set("Roughness", rough)
        for k, v in inputs.items():
            self.set(k, v)

    def set(self, socket, value):
        """Any Principled input, by its name in the UI. coat_weight and "Coat Weight" both work."""
        names = {i.name.lower(): i for i in self.bsdf.inputs}
        key = socket.replace("_", " ").lower()
        if key not in names:
            raise ValueError(f"Principled has no input {socket!r}. It has {sorted(names)}")
        names[key].default_value = value
        return self

    def node(self, kind, **props):
        n = self.nt.nodes.new(kind)
        for k, v in props.items():
            setattr(n, k, v)
        return n

    def wire(self, out, socket):
        """Connect an output to an input of the Principled node, by name."""
        self.nt.links.new(out, self.bsdf.inputs[socket] if isinstance(socket, str) else socket)
        return self

    def coord(self, kind="Object"):
        self._coord = self._coord or self.node("ShaderNodeTexCoord")
        return self._coord.outputs[kind]

    def noise(self, scale=5, detail=4, rough=0.5, stretch=(1, 1, 1), distortion=0.0, coord="Object"):
        mp = self.node("ShaderNodeMapping")
        mp.inputs["Scale"].default_value = stretch
        self.wire(self.coord(coord), mp.inputs["Vector"])
        n = self.node("ShaderNodeTexNoise")
        for k, v in dict(Scale=scale, Detail=detail, Roughness=rough, Distortion=distortion).items():
            n.inputs[k].default_value = v
        self.wire(mp.outputs[0], n.inputs["Vector"])
        return n.outputs["Factor"]

    def ramp(self, value, *stops):
        """stops: (position, color or grey)."""
        r = self.node("ShaderNodeValToRGB")
        self.wire(value, r.inputs[0])
        el = r.color_ramp.elements
        while len(el) < len(stops):
            el.new(0.5)
        for e, (pos, c) in zip(el, sorted(stops, key=lambda s: s[0])):
            e.position, e.color = pos, (*((c,) * 3 if isinstance(c, (int, float)) else c), 1)
        return r.outputs[0]

    def remap(self, value, lo, hi, from_lo=0.3, from_hi=0.7):
        m = self.node("ShaderNodeMapRange")
        self.wire(value, m.inputs["Value"])
        for k, v in {"From Min": from_lo, "From Max": from_hi, "To Min": lo, "To Max": hi}.items():
            m.inputs[k].default_value = v
        return m.outputs[0]

    def vary_roughness(self, lo, hi, scale=4, detail=8, **kw):
        """Smudges. One flat roughness value over a whole object is what reads as plastic."""
        return self.wire(self.remap(self.noise(scale, detail, 0.6, **kw), lo, hi), "Roughness")

    def bump(self, height, strength=0.1, distance=0.01):
        """Stacks. Each call sits on top of the one before."""
        b = self.node("ShaderNodeBump")
        b.inputs["Strength"].default_value, b.inputs["Distance"].default_value = strength, distance
        self.wire(height, b.inputs["Height"])
        if self._normal:
            self.wire(self._normal, b.inputs["Normal"])
        self._normal = b.outputs[0]
        return self.wire(self._normal, "Normal")

    def edge_mask(self, radius=0.02, sharp=(0.02, 0.2)):
        """0 on flats, 1 on corners. Cycles only. For worn edges."""
        bev = self.node("ShaderNodeBevel", samples=4)
        bev.inputs["Radius"].default_value = radius
        geo = self.node("ShaderNodeNewGeometry")
        dot = self.node("ShaderNodeVectorMath", operation="DOT_PRODUCT")
        self.wire(bev.outputs[0], dot.inputs[0])
        self.wire(geo.outputs["Normal"], dot.inputs[1])
        inv = self.node("ShaderNodeMath", operation="SUBTRACT")
        inv.inputs[0].default_value = 1
        self.wire(dot.outputs["Value"], inv.inputs[1])
        return self.remap(inv.outputs[0], 0, 1, *sharp)


def glow(name, color, strength):
    return Mat(name, (0, 0, 0), rough=1, emission_color=(*color, 1), emission_strength=strength).mat


# ---------------------------------------------------------------- light and air


def area(name, loc, target, size, power, color=(1, 1, 1), size_y=None, spread=180, parent=None, camera_visible=False):
    """A softbox pointed at something. Big and close is soft. Small and far is hard."""
    la = bpy.data.lights.new(name, "AREA")
    la.energy, la.color, la.size, la.spread = power, color, size, math.radians(spread)
    if size_y:
        la.shape, la.size_y = "RECTANGLE", size_y
    ob = bpy.data.objects.new(name, la)
    ob.location = loc
    ob.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    ob.visible_camera = camera_visible
    return link(ob, parent)


def spot(name, loc, target, power, color=(1, 1, 1), angle=30, blend=0.4, radius=0.1):
    la = bpy.data.lights.new(name, "SPOT")
    la.energy, la.color, la.spot_size, la.spot_blend = power, color, math.radians(angle), blend
    la.shadow_soft_size = radius
    ob = bpy.data.objects.new(name, la)
    ob.location = loc
    ob.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    return link(ob)


def haze(center, size, density=0.02, color=(1, 1, 1), anisotropy=0.4, patchy=0.0, scale=0.5):
    """Air you can see light in. A box around the set, never the whole world."""
    m = bpy.data.materials.new("haze")
    nt = m.node_tree
    nt.nodes.clear()
    out, vol = nt.nodes.new("ShaderNodeOutputMaterial"), nt.nodes.new("ShaderNodeVolumePrincipled")
    vol.inputs["Color"].default_value = (*color, 1)
    vol.inputs["Density"].default_value, vol.inputs["Anisotropy"].default_value = density, anisotropy
    nt.links.new(vol.outputs[0], out.inputs["Volume"])
    if patchy:
        co, n, mr = (nt.nodes.new(k) for k in ("ShaderNodeTexCoord", "ShaderNodeTexNoise", "ShaderNodeMapRange"))
        n.inputs["Scale"].default_value, n.inputs["Detail"].default_value = scale, 3
        nt.links.new(co.outputs["Object"], n.inputs["Vector"])
        nt.links.new(n.outputs["Factor"], mr.inputs["Value"])
        mr.inputs["From Min"].default_value, mr.inputs["From Max"].default_value = 0.35, 0.7
        mr.inputs["To Min"].default_value, mr.inputs["To Max"].default_value = density * (1 - patchy), density * (1 + patchy)
        nt.links.new(mr.outputs[0], vol.inputs["Density"])
    x, y, z = (v / 2 for v in size)
    me = bpy.data.meshes.new("haze")
    me.from_pydata([(a * x, b * y, c * z) for a in (-1, 1) for b in (-1, 1) for c in (-1, 1)], [],
                   [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)])
    me.materials.append(m)
    ob = bpy.data.objects.new("haze", me)
    ob.location = center
    return link(ob)


# ---------------------------------------------------------------- motion


def smooth(t):
    """Ease in and out, 0 to 1."""
    t = min(max(t, 0.0), 1.0)
    return t * t * t * (t * (6 * t - 15) + 10)


def mix(a, b, t):
    if isinstance(a, (int, float)):
        return a + (b - a) * t
    return Vector(a).lerp(Vector(b), t)


def fcurves(owner):
    """Actions have no .fcurves in Blender 5. They live in a channelbag."""
    act = owner.animation_data and owner.animation_data.action
    return [fc for la in act.layers for st in la.strips for cb in st.channelbags for fc in cb.fcurves] if act else []


def bake(owner, path, fn, first, last, index=-1):
    """
    owner.path = fn(frame) for every frame, straight lines between. Use it for
    anything you can write as a function of time: spinning, ticking, drifting.
    """
    for f in range(first, last + 1):
        v = fn(f)
        if index >= 0:
            getattr(owner, path)[index] = v
        else:
            setattr(owner, path, v)
        owner.keyframe_insert(path, index=index, frame=f)
    for fc in fcurves(owner):
        if fc.data_path == path:
            for k in fc.keyframe_points:
                k.interpolation = "LINEAR"


def drift(seed, t):
    """Smooth random wandering, the same on every run. mathutils' noise_vector is not: it changes each time Blender starts."""
    return Vector(noise.noise((seed + 31.7 * k, t, 0.5)) for k in range(3))


def camera(name, first, last, pos, look, lens=50, fstop=2.8, focus=None, shake=0.0, roll=0.0, clip=0.01):
    """
    One shot. pos, look, focus, lens, fstop and roll are each a value or a
    function of t, which runs 0 to 1 over the shot. Focus is a point in the world.
    Leave it out to hold focus on `look`. shake is in scene units, for a hand-held
    drift. 0.002 of the distance to the subject is plenty.
    """
    cam = bpy.data.cameras.new(name)
    ob = link(bpy.data.objects.new(name, cam))
    cam.sensor_width, cam.clip_start, cam.clip_end = 36, clip, 10000
    cam.dof.use_dof, cam.dof.aperture_blades = True, 9
    at = lambda v, t: v(t) if callable(v) else v
    seed = random.Random(name).random() * 100
    for f in range(first - 1, last + 2):  # one extra each side so motion blur has a slope
        t = (f - first) / max(last - first, 1)
        p, l = Vector(at(pos, t)), Vector(at(look, t))
        if shake:
            s = f / SCENE.render.fps
            p += shake * drift(seed, s * 0.7) + 0.25 * shake * drift(seed + 5, s * 2.9)
            l += shake * drift(seed + 9, s * 0.6)
        q = (l - p).to_track_quat("-Z", "Y").to_matrix().to_4x4() @ Matrix.Rotation(math.radians(at(roll, t)), 4, "Z")
        ob.location, ob.rotation_mode = p, "QUATERNION"
        rot = q.to_quaternion()
        if f >= first and rot.dot(ob.rotation_quaternion) < 0:
            rot.negate()
        ob.rotation_quaternion = rot
        cam.lens, cam.dof.aperture_fstop = at(lens, t), at(fstop, t)
        point = Vector(at(focus, t)) if focus is not None else l
        cam.dof.focus_distance = max((point - p).dot(rot @ Vector((0, 0, -1))), 0.01)
        ob.keyframe_insert("location", frame=f)
        ob.keyframe_insert("rotation_quaternion", frame=f)
        for path in ("lens", "dof.aperture_fstop", "dof.focus_distance"):
            cam.keyframe_insert(path, frame=f)
    return ob


# ---------------------------------------------------------------- lens and grade


def effect(name, **inputs):
    """
    Add one of Blender's built-in compositor effects: Bloom, Vignette, Film Grain,
    Chromatic Aberration, Split Toning, Tune Image. Inputs by their name in the UI.
    """
    if name not in bpy.data.node_groups:
        lib = os.path.join(bpy.utils.resource_path("LOCAL"), "datafiles/assets/nodes/compositing_nodes_essentials.blend")
        with bpy.data.libraries.load(lib) as (_, to):
            to.node_groups = [name]
    fx = SCENE.compositor_effects.new(name)
    fx.node_group = bpy.data.node_groups[name]
    for item in fx.node_group.interface.items_tree:
        key = getattr(item, "name", "").lower().replace(" ", "_")
        if getattr(item, "in_out", "") == "INPUT" and key in inputs:
            getattr(fx.properties.inputs, item.identifier).value = inputs.pop(key)
    if inputs:
        raise ValueError(f"{name} has no input {list(inputs)}")
    return fx


def lens(bloom=0.25, bloom_from=1.5, fringe=0.02, vignette=0.35, grain=0.25):
    """The finish. Every value is small on purpose. If you can point at it, halve it."""
    if bloom:
        effect("Bloom", strength=bloom, threshold=bloom_from, size=0.6, quality="High")
    if fringe:
        effect("Chromatic Aberration", factor=fringe)
    if vignette:
        effect("Vignette", factor=vignette)
    if grain:
        effect("Film Grain", factor=grain, animated=True, preset="Custom", iso=200)


# ---------------------------------------------------------------- render


def main(build, shots, engine="CYCLES", **reset_args):
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("preset", choices=list(PRESETS))
    ap.add_argument("--out", default="out")
    ap.add_argument("--shot")
    ap.add_argument("--frames")
    ap.add_argument("--samples", type=int)
    ap.add_argument("--scale", type=int)
    ap.add_argument("--engine", default=engine)
    ap.add_argument("--fresh", action="store_true")
    ap.add_argument("--save", action="store_true", help="also write the .blend")
    ap.add_argument("--raw", action="store_true", help="no lens effects and no contrast look, to compare the grade against")
    a = ap.parse_args(argv)

    s = reset(**reset_args)
    t0 = time.time()
    build()
    names = a.shot.split(",") if a.shot else list(shots)
    cams = {n: shots[n][2](n, shots[n][0], shots[n][1]) for n in names}
    quality(a.preset, a.engine, a.samples, a.scale)
    s.frame_start, s.frame_end = min(v[0] for v in shots.values()), max(v[1] for v in shots.values())
    img = s.render.image_settings
    img.file_format, img.color_mode, img.color_depth = "PNG", "RGB", "16"
    img.compression = 15
    folder = os.path.abspath(os.path.join(a.out, a.preset + ("-raw" if a.raw else "")))
    if a.raw:
        s.compositor_effects.clear()
        s.view_settings.look = "None"
    os.makedirs(folder, exist_ok=True)
    if a.save:
        s.camera = cams[names[0]]
        bpy.ops.wm.save_as_mainfile(filepath=os.path.join(folder, "film.blend"))
    print(f"KIT built in {time.time() - t0:.1f}s, {sum(len(o.data.polygons) for o in s.objects if o.type == 'MESH'):,} faces", flush=True)

    asked = [int(f) for f in a.frames.split(",")] if a.frames else None
    done, start = 0, time.time()
    for n in names:
        first, last, _ = shots[n]
        s.camera = cams[n]
        if asked:
            todo = [f for f in asked if first <= f <= last]
        elif a.preset == "stills":
            todo = [first, (first + last) // 2, last]
        else:
            todo = list(range(first, last + 1))
        for f in todo:
            path = os.path.join(folder, f"{f:04d}.png")
            if a.preset != "stills" and not a.fresh and not asked and os.path.exists(path) and os.path.getsize(path):
                continue
            s.frame_set(f)
            s.render.filepath = path
            t = time.time()
            bpy.ops.render.render(write_still=True)
            done += 1
            print(f"KIT {n} {f} {time.time() - t:.1f}s", flush=True)
    if done:
        print(f"KIT {done} frames, {(time.time() - start) / done:.1f}s each, in {folder}", flush=True)
