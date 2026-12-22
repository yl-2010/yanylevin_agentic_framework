"""
Blender model to a small .glb that three.js can load. Blender 5.3, works with kit.py.

    import kit, web
    kit.reset()
    ...build the model...
    web.bake([ob1, ob2], size=1024)      # only for objects with procedural materials
    web.export("model.glb")              # everything in the scene, or export(path, [obs])

A .glb carries meshes, bones, keyframes, plain material values, and image textures. It
drops node textures, hair, lights from areas, volumes, and the compositor. bake() turns
node textures into images. Fur has to be rebuilt on the page, as shells or cards.
"""
import os

import bpy

import kit


def bake(objects, size=1024, samples=8, margin=8):
    """Replace each object's node material with one that uses three baked images."""
    s = bpy.context.scene
    bpy.context.view_layer.update()
    kit.quality("final", "CYCLES", samples=samples)
    s.cycles.use_denoising = False
    s.cycles.use_adaptive_sampling = False
    s.render.bake.margin = margin
    for ob in objects:
        for o in bpy.context.view_layer.objects:
            o.select_set(False)
        ob.select_set(True)
        bpy.context.view_layer.objects.active = ob
        if ob.type != "MESH":
            bpy.ops.object.convert(target="MESH")
            ob = bpy.context.object
        if ob.data.users > 1:
            ob.data = ob.data.copy()
        uv = ob.data.uv_layers.new(name="baked")
        ob.data.uv_layers.active = uv
        uv.active_render = True
        bpy.ops.object.mode_set(mode="EDIT")
        bpy.ops.mesh.select_all(action="SELECT")
        bpy.ops.uv.smart_project(angle_limit=1.15, island_margin=0.004)
        bpy.ops.object.mode_set(mode="OBJECT")
        for i, slot in enumerate(ob.material_slots):  # a private copy, so sharing a material is safe
            slot.material = slot.material.copy()
        mats = [sl.material for sl in ob.material_slots]
        img = {}
        for kind in ("color", "orm", "normal"):
            img[kind] = bpy.data.images.new(f"{ob.name}_{kind}", size, size)
            if kind != "color":
                img[kind].colorspace_settings.name = "Non-Color"
            undo = []
            for m in mats:
                nt = m.node_tree
                t = nt.nodes.new("ShaderNodeTexImage")
                t.image = img[kind]
                nt.nodes.active = t
                if kind != "normal":
                    undo.append((m, *_emit(m, kind)))
            bpy.ops.object.bake(type="NORMAL" if kind == "normal" else "EMIT")
            for m, link_from, out in undo:
                m.node_tree.links.new(link_from, out)
        new = kit.Mat(f"{ob.name}_baked")
        tex = {k: new.node("ShaderNodeTexImage", image=v) for k, v in img.items()}
        for v in img.values():
            v.pack()
        new.wire(tex["color"].outputs[0], "Base Color")
        sep = new.node("ShaderNodeSeparateColor")
        new.wire(tex["orm"].outputs[0], sep.inputs[0])
        new.wire(sep.outputs["Green"], "Roughness").wire(sep.outputs["Blue"], "Metallic")
        nm = new.node("ShaderNodeNormalMap")
        new.wire(tex["normal"].outputs[0], nm.inputs["Color"])
        new.wire(nm.outputs[0], "Normal")
        ob.data.materials.clear()
        ob.data.materials.append(new.mat)
        for f in ob.data.polygons:
            f.material_index = 0


def _emit(m, kind):
    """Send a channel of the Principled node straight to the output, and say how to undo it."""
    nt = m.node_tree
    out = next(n for n in nt.nodes if n.bl_idname == "ShaderNodeOutputMaterial" and n.is_active_output).inputs["Surface"]
    was = out.links[0].from_socket
    b = next(n for n in nt.nodes if n.bl_idname == "ShaderNodeBsdfPrincipled")
    em = nt.nodes.new("ShaderNodeEmission")

    def feed(name, to):
        i = b.inputs[name]
        if i.links:
            nt.links.new(i.links[0].from_socket, to)
        else:
            to.default_value = i.default_value

    if kind == "color":
        feed("Base Color", em.inputs["Color"])
    else:
        c = nt.nodes.new("ShaderNodeCombineColor")
        c.inputs["Red"].default_value = 1
        feed("Roughness", c.inputs["Green"])
        feed("Metallic", c.inputs["Blue"])
        nt.links.new(c.outputs[0], em.inputs["Color"])
    nt.links.new(em.outputs[0], out)
    return was, out


def export(path, objects=None):
    bpy.context.view_layer.update()
    for o in bpy.context.view_layer.objects:
        o.select_set(objects is None or o in objects)
    path = os.path.abspath(path)
    bpy.ops.export_scene.gltf(
        filepath=path, export_format="GLB", use_selection=objects is not None, export_apply=True, export_yup=True,
        export_meshopt_compression_enable=True, export_image_format="WEBP", export_image_quality=82,
        export_animations=True, export_gpu_instances=True,
    )
    print(f"KIT {path} {os.path.getsize(path) / 1024:.0f} KB")
