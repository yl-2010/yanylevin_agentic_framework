"""
Animals and other soft things for kit.py. Blender 5.3.

    body = creature.sculpt("body", [((0, 0, 1), (.6, .8, .6)), ...], skin)    # ellipsoids melted together
    rig  = creature.rig(body, {"spine": (head, tail, None), "head": (head, tail, "spine")})
    creature.fur(body, 250_000, coat, length=..., flow=..., color=...)       # follows the rig
    creature.hold(eye, rig, "head")                                          # rigid parts ride a bone
    creature.pose(rig, "head", lambda f: (pitch, roll, yaw), 1, 120)

Build an animal once, in one function, and call it for every shot. The seeds are
fixed, so the coat is the same hair for hair in every shot and every run.
"""
import math

import bpy
import bmesh
import numpy as np
from mathutils import Euler, Matrix, Vector, kdtree

import kit


def sculpt(name, parts, mat, voxel=0.03, melt=12, wobble=None):
    """
    parts: (center, radii[, rotation in degrees]). They are fused and the seams are
    melted, so overlap them well. More melt is softer. wobble(co) -> offset adds
    detail, for rocks and bark.
    """
    bm = bmesh.new()
    for p in parts:
        c, r, rot = (*p, (0, 0, 0))[:3]
        m = Matrix.LocRotScale(Vector(c), Euler([math.radians(a) for a in rot]), Vector(r))
        bmesh.ops.create_icosphere(bm, subdivisions=5, radius=1, matrix=m)
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    ob = kit.link(bpy.data.objects.new(name, me))
    rm = ob.modifiers.new("fuse", "REMESH")
    rm.mode, rm.voxel_size = "VOXEL", voxel
    sm = ob.modifiers.new("melt", "SMOOTH")
    sm.factor, sm.iterations = 0.5, melt
    new = bpy.data.meshes.new_from_object(ob.evaluated_get(bpy.context.evaluated_depsgraph_get()))
    ob.modifiers.clear()
    ob.data = new
    bpy.data.meshes.remove(me)
    if wobble:
        for v in new.vertices:
            v.co += Vector(wobble(v.co))
    new.name = name
    new.materials.clear()
    new.materials.append(mat)
    new.shade_smooth()
    return ob


def rig(ob, bones, name="rig"):
    """bones: name -> (head, tail, parent name or None), parents first. Weights are automatic."""
    arm = bpy.data.armatures.new(name)
    ro = kit.link(bpy.data.objects.new(name, arm))
    vl = bpy.context.view_layer
    vl.update()
    for o in vl.objects:
        o.select_set(False)
    vl.objects.active = ro
    ro.select_set(True)
    bpy.ops.object.mode_set(mode="EDIT")
    for n, (h, t, parent) in bones.items():
        b = arm.edit_bones.new(n)
        b.head, b.tail = h, t
        if parent:
            b.parent = arm.edit_bones[parent]
    bpy.ops.object.mode_set(mode="OBJECT")
    ob.select_set(True)
    bpy.ops.object.parent_set(type="ARMATURE_AUTO")
    if not any(v.groups for v in ob.data.vertices):
        raise RuntimeError("automatic weights failed. Bones must be inside the body")
    for pb in ro.pose.bones:
        pb.rotation_mode = "XYZ"
    return ro


def hold(ob, ro, bone):
    """Fix a rigid part, such as an eye, to a bone where it stands now."""
    bpy.context.view_layer.update()
    world, pb = ob.matrix_world.copy(), ro.pose.bones[bone]
    ob.parent, ob.parent_type, ob.parent_bone = ro, "BONE", bone
    ob.matrix_parent_inverse = (ro.matrix_world @ pb.matrix @ Matrix.Translation((0, pb.length, 0))).inverted()
    ob.matrix_world = world
    return ob


def pose(ro, bone, fn, first, last, what="rotation_euler"):
    """
    fn(frame) -> three numbers around the WORLD axes x, y, z: degrees for a rotation.
    With what="scale" they are the bone's own scale. Every frame is keyed.
    """
    pb = ro.pose.bones[bone]
    rest = ro.data.bones[bone].matrix_local.to_3x3()
    for f in range(first - 1, last + 2):
        v = fn(f)
        if what == "rotation_euler":
            m = rest.inverted() @ Euler([math.radians(a) for a in v]).to_matrix() @ rest
            pb.rotation_euler = m.to_euler("XYZ", pb.rotation_euler)
        else:
            setattr(pb, what, v)
        pb.keyframe_insert(what, frame=f)


def coat(name="coat", rough=0.32, radial=0.45, variation=0.12, tip=0.0, root=0.25):
    """
    Principled Hair that takes its color from fur(color=...). root darkens the base of
    each hair, which gives the coat depth. tip lightens the end, for a frosted coat.
    """
    m = bpy.data.materials.new(name)
    nt = m.node_tree
    nt.nodes.clear()
    N, L = nt.nodes.new, nt.links.new
    out, h = N("ShaderNodeOutputMaterial"), N("ShaderNodeBsdfHairPrincipled")
    h.model, h.parametrization = "CHIANG", "COLOR"
    h.inputs["Roughness"].default_value, h.inputs["Radial Roughness"].default_value = rough, radial
    h.inputs["Random Roughness"].default_value = 0.3
    at, info = N("ShaderNodeAttribute"), N("ShaderNodeHairInfo")
    at.attribute_name = "fur_color"
    # value along the strand, times a random value per strand
    ramp = N("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].color = (1 - root,) * 3 + (1,)
    ramp.color_ramp.elements[0].position = 0.1
    ramp.color_ramp.elements[1].color = (1 + tip,) * 3 + (1,)
    ramp.color_ramp.elements[1].position = 0.8
    L(info.outputs["Intercept"], ramp.inputs[0])
    rnd = N("ShaderNodeMapRange")
    rnd.inputs["To Min"].default_value, rnd.inputs["To Max"].default_value = 1 - variation, 1 + variation
    L(info.outputs["Random"], rnd.inputs["Value"])
    mul = N("ShaderNodeVectorMath")
    mul.operation = "MULTIPLY"
    L(at.outputs["Color"], mul.inputs[0])
    L(ramp.outputs[0], mul.inputs[1])
    sc = N("ShaderNodeVectorMath")
    sc.operation = "SCALE"
    L(mul.outputs[0], sc.inputs[0])
    L(rnd.outputs[0], sc.inputs["Scale"])
    L(sc.outputs[0], h.inputs["Color"])
    L(h.outputs[0], out.inputs[0])
    return m


def _call(fn, p, n, width):
    v = fn(p, n) if callable(fn) else fn
    return np.broadcast_to(np.asarray(v, dtype=np.float32).reshape((-1, width) if width > 1 else (-1,)), (len(p), width) if width > 1 else (len(p),))


def fur(ob, count, mat, length=0.1, flow=(0, 1, -0.4), color=(0.4, 0.25, 0.12), lift=0.35, thick=0.0016,
        clump=0.55, clumps=0.03, frizz=0.10, points=7, seed=1, name="fur"):
    """
    Real hair curves on a mesh. Call it twice for an animal: a short dense undercoat,
    then fewer, longer, darker guard hairs.

    length, flow, color: a value, or a function of numpy arrays (p, n), each (N, 3), the
    root positions and normals in object space. length returns (N,), the others (N, 3).
    A length of 0 means bare skin: eyes, nose, paw pads.
    flow: the way the coat is brushed. lift: 0 lies flat, 1 stands straight up.
    clump: how far tips lean into tufts. clumps: tufts per hair, so 0.03 is about 33 hairs each.
    """
    rng = np.random.default_rng(seed)
    me = ob.data
    bm = bmesh.new()
    bm.from_mesh(me)
    if any(len(f.verts) > 3 for f in bm.faces):
        bmesh.ops.triangulate(bm, faces=bm.faces)
        bm.to_mesh(me)
    bm.free()
    nt = len(me.polygons)
    co, no = np.empty(len(me.vertices) * 3, np.float32), np.empty(len(me.vertices) * 3, np.float32)
    me.vertices.foreach_get("co", co)
    me.vertices.foreach_get("normal", no)
    co, no = co.reshape(-1, 3), no.reshape(-1, 3)
    tri = np.empty(nt * 3, np.int32)
    me.loops.foreach_get("vertex_index", tri)
    tri = tri.reshape(-1, 3)

    # Every triangle gets its own corner of UV space, so each root maps to one place on the skin
    side = math.ceil(math.sqrt(nt))
    cell = np.stack([np.arange(nt) % side, np.arange(nt) // side], 1)[:, None, :].astype(np.float32)
    corner = np.array([[0.1, 0.1], [0.9, 0.1], [0.1, 0.9]], np.float32)[None]
    uv = (cell + corner) / side
    if "fur_uv" not in me.uv_layers:
        me.uv_layers.new(name="fur_uv").uv.foreach_set("vector", uv.reshape(-1))

    a, b, c = (co[tri[:, i]] for i in range(3))
    size = np.linalg.norm(np.cross(b - a, c - a), axis=1)
    pick = rng.choice(nt, count, p=size / size.sum())
    w = rng.random((count, 2), np.float32)
    w = np.where(w.sum(1, keepdims=True) > 1, 1 - w, w)
    w = np.concatenate([1 - w.sum(1, keepdims=True), w], 1)
    root = np.einsum("ni,nij->nj", w, co[tri[pick]])
    nrm = np.einsum("ni,nij->nj", w, no[tri[pick]])
    nrm /= np.linalg.norm(nrm, axis=1, keepdims=True) + 1e-9
    ruv = np.einsum("ni,nij->nj", w, uv[pick])

    ln = _call(length, root, nrm, 1).copy()
    keep = ln > 1e-4
    root, nrm, ruv, ln = root[keep], nrm[keep], ruv[keep], ln[keep]
    n = len(root)
    ln *= rng.uniform(0.7, 1.15, n)
    fl = _call(flow, root, nrm, 3).copy()
    fl -= nrm * np.einsum("ij,ij->i", fl, nrm)[:, None]
    fl /= np.linalg.norm(fl, axis=1, keepdims=True) + 1e-6
    fl += rng.normal(0, 0.18, (n, 3))

    t = np.linspace(0, 1, points, dtype=np.float32)[None, :, None]
    up, along = nrm[:, None], fl[:, None]
    L = ln[:, None, None]
    # leaves the skin at `lift`, then lies down along the flow
    strand = root[:, None] + L * (up * (lift * t + (1 - lift) * 0.35 * t * (1 - t)) + along * ((1 - lift) * t + lift * 0.6 * t * t))
    if clump:
        k = max(int(n * clumps), 1)
        lead = rng.choice(n, k, replace=False)
        tree = kdtree.KDTree(k)
        for i, j in enumerate(lead):
            tree.insert(root[j], i)
        tree.balance()
        near = lead[np.fromiter((tree.find(r)[1] for r in root), np.int64, n)]
        pull = clump * rng.uniform(0.5, 1.2, n)[:, None, None] * t ** 1.6
        strand += (strand[near] - strand) * np.clip(pull, 0, 0.95)
    if frizz:
        ph = rng.uniform(0, 6.28, (n, 1, 3))
        strand += L * frizz * t * np.sin(ph + t * rng.uniform(3, 9, (n, 1, 3)))

    hc = bpy.data.hair_curves.new(name)
    hc.add_curves([points] * n)
    hc.position_data.foreach_set("vector", strand.astype(np.float32).reshape(-1))
    taper = thick * (1 - 0.85 * t[0, :, 0] ** 2)
    hc.attributes.new("radius", "FLOAT", "POINT").data.foreach_set("value", np.tile(taper, n).astype(np.float32))
    hc.attributes.new("surface_uv_coordinate", "FLOAT2", "CURVE").data.foreach_set("vector", ruv.astype(np.float32).reshape(-1))
    rgba = np.ones((n, 4), np.float32)
    rgba[:, :3] = _call(color, root, nrm, 3)
    hc.attributes.new("fur_color", "FLOAT_COLOR", "CURVE").data.foreach_set("color", rgba.reshape(-1))
    hc.set_types(type="CATMULL_ROM")
    hc.materials.append(mat)
    hc.surface, hc.surface_uv_map = ob, "fur_uv"
    ob.add_rest_position_attribute = True
    fo = kit.link(bpy.data.objects.new(name, hc))
    fo.parent = ob

    ng = bpy.data.node_groups.get("follow skin")
    if ng is None:
        ng = bpy.data.node_groups.new("follow skin", "GeometryNodeTree")
        ng.interface.new_socket("Geometry", in_out="INPUT", socket_type="NodeSocketGeometry")
        ng.interface.new_socket("Geometry", in_out="OUTPUT", socket_type="NodeSocketGeometry")
        i, d, o = (ng.nodes.new(k) for k in ("NodeGroupInput", "GeometryNodeDeformCurvesOnSurface", "NodeGroupOutput"))
        ng.links.new(i.outputs[0], d.inputs[0])
        ng.links.new(d.outputs[0], o.inputs[0])
    fo.modifiers.new("follow", "NODES").node_group = ng
    return fo


def near(p, center, radius, soft):
    """1 inside a ball, 0 outside, blended over `soft`. For painting length and color."""
    d = np.linalg.norm(p - np.asarray(center, np.float32), axis=1)
    return np.clip((radius + soft - d) / soft, 0, 1)


def blend(a, b, m):
    a, b = np.asarray(a, np.float32), np.asarray(b, np.float32)
    m = np.asarray(m, np.float32)
    return a + (b - a) * (m[:, None] if max(a.ndim, b.ndim) == 2 or (a.ndim == 1 and a.shape == (3,)) else m)
