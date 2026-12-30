import {describe, expect, it, vi} from "vitest";
import {Zcl} from "zigbee-herdsman";
import {findByDevice} from "../src/index";
import type {Definition, Zh} from "../src/lib/types";
import {mockDevice} from "./utils";

const models = [
    {model: "H2-ZB-SW-V1", ids: [1, 2, 3, 4]},
    {model: "H2-ZB-SW-V1-6CH", ids: [1, 2, 3, 4, 5, 6]},
];

function mockSwitch(model: string, ids: number[], supported: number[]) {
    return mockDevice({
        modelID: model,
        manufacturerID: 0xf1a5,
        endpoints: ids.map((Id) => ({
            ID: Id,
            inputClusters: ["genBasic", "genMultistateValue"],
            inputClusterIDs: supported.includes(Id) ? [0xfc11] : [],
            outputClusters: ["genOnOff", "genLevelCtrl", "lightingColorCtrl"],
        })),
    });
}

function exposes(definition: Definition, device: Zh.Device) {
    return typeof definition.exposes === "function" ? definition.exposes(device, {}) : definition.exposes;
}

describe.each(models)("Coselig $model", ({model, ids}) => {
    async function fixture(supported = ids) {
        const device = mockSwitch(model, ids, supported);
        const definition = await findByDevice(device);
        await definition.configure(device, device.getEndpoint(1), definition);
        return {definition, device};
    }

    it("matches its own definition and maps every channel to an endpoint", async () => {
        const {definition, device} = await fixture();
        expect(definition.model).toBe(model);
        expect(definition.endpoint(device)).toEqual(Object.fromEntries(ids.map((id) => [`ch${id}`, id])));
    });

    it("exposes the scene settings, mode and actions of every channel", async () => {
        const {definition, device} = await fixture();
        const features = exposes(definition, device);
        const settings = features.filter((feature) => /^(native_scene|scene_group_id|scene_id)$/.test(feature.name));
        expect(settings).toHaveLength(3 * ids.length);
        expect(settings.every((feature) => feature.access === 7 && feature.category === "config")).toBe(true);
        for (const feature of settings.filter((setting) => setting.type === "numeric")) {
            expect(feature).toMatchObject({value_min: 0, value_max: feature.name === "scene_group_id" ? 65527 : 255, value_step: 1});
        }
        for (const ep of ids) {
            expect(features.find((feature) => feature.property === `native_scene_ch${ep}`)?.description).toBe("Enable scene recall");
            expect(features.find((feature) => feature.property === `scene_group_id_ch${ep}`)?.description).toBe("Group ID (0 = disabled)");
            expect(features.find((feature) => feature.property === `scene_id_ch${ep}`)?.description).toBe("Scene ID to recall");
            expect(features.find((feature) => feature.property === `mode_ch${ep}`)).toMatchObject({
                values: ["button_multi", "button_toggle", "button_scene", "rocker_toggle", "rocker_follow", "rocker_reverse"],
            });
        }
        const action = features.find((feature) => feature.name === "action");
        expect(action).toMatchObject({values: expect.arrayContaining(ids.map((id) => `scene_ch${id}`))});
        expect("values" in action && action.values).toHaveLength(12 * ids.length);
    });

    it("does not expose, read, bind or configure scene settings on firmware without 0xfc11", async () => {
        const {definition, device} = await fixture([]);
        expect(exposes(definition, device).filter((feature) => /^(native_scene|scene_group_id|scene_id)$/.test(feature.name))).toEqual([]);
        for (const ep of device.endpoints) {
            expect(vi.mocked(ep.read).mock.calls.every(([cluster]) => cluster !== "h2SceneConfig")).toBe(true);
            expect(vi.mocked(ep.bind).mock.calls.every(([cluster]) => cluster !== "h2SceneConfig")).toBe(true);
            expect(vi.mocked(ep.configureReporting).mock.calls.every(([cluster]) => cluster !== "h2SceneConfig")).toBe(true);
        }
        const converter = definition.toZigbee.find((c) => c.key?.includes("native_scene"));
        const meta = {device, mapped: definition, endpoint_name: "ch1"} as never;
        await expect(converter.convertSet(device.getEndpoint(1), "native_scene", "ON", meta)).rejects.toThrow("0xfc11");
        await expect(converter.convertGet(device.getEndpoint(1), "native_scene", meta)).rejects.toThrow("not supported");
    });

    it("gates each endpoint independently and configures reporting on supported endpoints", async () => {
        const {definition, device} = await fixture([2, 4]);
        const settings = exposes(definition, device).filter((feature) => /^(native_scene|scene_group_id|scene_id)$/.test(feature.name));
        expect(settings.map((feature) => feature.endpoint)).toEqual(["ch2", "ch2", "ch2", "ch4", "ch4", "ch4"]);
        for (const ep of device.endpoints) {
            const calls = vi.mocked(ep.configureReporting).mock.calls.filter(([cluster]) => cluster === "h2SceneConfig");
            expect(calls).toHaveLength([2, 4].includes(ep.ID) ? 3 : 0);
            for (const [, [item]] of calls) expect(item).toMatchObject({minimumReportInterval: 0, maximumReportInterval: 3600});
            const reads = vi.mocked(ep.read).mock.calls.filter(([cluster]) => cluster === "h2SceneConfig");
            expect(reads).toHaveLength([2, 4].includes(ep.ID) ? 3 : 0);
        }
    });

    it("passes real Endpoint.write permissions and builds correct write frames for all scene attributes", async () => {
        const {definition, device} = await fixture();
        const attributes = [
            ["native_scene", "nativeScene", 0, Zcl.DataType.BOOLEAN, "ON", 1],
            ["scene_group_id", "groupId", 1, Zcl.DataType.UINT16, 1, 1],
            ["scene_id", "sceneId", 2, Zcl.DataType.UINT8, 1, 1],
        ] as const;
        for (const ep of device.endpoints) {
            // Restore real herdsman validation. Only the transport boundary is mocked.
            vi.mocked(ep.write).mockRestore();
            const send = vi.spyOn(ep, "zclCommand" as never).mockResolvedValue(undefined as never);
            const endpointName = `ch${ep.ID}`;
            const meta = {device, mapped: definition, endpoint_name: endpointName} as never;
            for (const [key, name, id, type, value, wire] of attributes) {
                const cluster = Zcl.Utils.getCluster("h2SceneConfig", 0xf1a5, device.customClusters);
                const attribute = cluster.attributes[name];
                expect(attribute.write).toBe(true);
                // Reproduce the original error and prove it occurs before transport.
                delete attribute.write;
                send.mockClear();
                await expect(ep.write("h2SceneConfig", {[name]: wire}, {manufacturerCode: 0xf1a5})).rejects.toThrow(
                    `${name} (${id}) is not writable`,
                );
                expect(send).not.toHaveBeenCalled();
                attribute.write = true;
                const converter = definition.toZigbee.find((c) => c.key?.includes(key) && c.endpoints?.includes(endpointName));
                await converter.convertSet(ep, key, value, meta);
                expect(send).toHaveBeenCalledTimes(1);
                const [sentCluster, command, payload, options] = send.mock.calls[0];
                expect(sentCluster).toMatchObject({ID: 0xfc11, manufacturerCode: 0xf1a5});
                expect(command).toBe("write");
                expect(payload).toEqual([{attrId: id, attrData: wire, dataType: type}]);
                expect(options).toMatchObject({manufacturerCode: 0xf1a5});
                const frame = Zcl.Frame.create(
                    Zcl.FrameType.GLOBAL,
                    Zcl.Direction.CLIENT_TO_SERVER,
                    true,
                    0xf1a5,
                    1,
                    "write",
                    cluster,
                    payload,
                    device.customClusters,
                );
                const buffer = frame.toBuffer();
                expect(buffer.readUInt16LE(1)).toBe(0xf1a5);
                const decoded = Zcl.Frame.fromBuffer(0xfc11, Zcl.Header.fromBuffer(buffer), buffer, device.customClusters);
                expect(decoded.payload).toEqual(payload);
            }
        }
    });

    it("uses manufacturer-specific typed attributes and round-trips every channel", async () => {
        const {definition, device} = await fixture();
        const cluster = Zcl.Utils.getCluster("h2SceneConfig", 0xf1a5, device.customClusters);
        expect(cluster).toMatchObject({ID: 0xfc11, manufacturerCode: 0xf1a5});
        expect(cluster.attributes.nativeScene).toMatchObject({ID: 0, type: Zcl.DataType.BOOLEAN, manufacturerCode: 0xf1a5});
        for (const ep of device.endpoints) {
            const endpointName = `ch${ep.ID}`;
            const meta = {device, mapped: definition, endpoint_name: endpointName, options: {}} as never;
            for (const [key, attribute, value, wire] of [
                ["native_scene", "nativeScene", "ON", 1],
                ["scene_group_id", "groupId", 65527, 65527],
                ["scene_id", "sceneId", 255, 255],
            ] as const) {
                const converter = definition.toZigbee.find((c) => c.key?.includes(key) && c.endpoints?.includes(endpointName));
                await converter.convertSet(ep, key, value, meta);
                expect(ep.write).toHaveBeenLastCalledWith("h2SceneConfig", {[attribute]: wire}, {manufacturerCode: 0xf1a5});
                expect(ep.read).toHaveBeenLastCalledWith("h2SceneConfig", [attribute], {manufacturerCode: 0xf1a5});
                await converter.convertGet(ep, key, meta);
                const decoded = definition.fromZigbee
                    .filter((c) => c.cluster === "h2SceneConfig")
                    .map((c) => c.convert(definition, {endpoint: ep, data: {[attribute]: wire}, type: "readResponse"} as never, vi.fn(), {}, meta))
                    .filter(Boolean);
                expect(decoded).toContainEqual({[`${key}_${endpointName}`]: value});
            }
            const binary = definition.toZigbee.find((c) => c.key?.includes("native_scene") && c.endpoints?.includes(endpointName));
            await binary.convertSet(ep, "native_scene", "OFF", meta);
            expect(ep.write).toHaveBeenLastCalledWith("h2SceneConfig", {nativeScene: 0}, {manufacturerCode: 0xf1a5});
            await expect(binary.convertSet(ep, "native_scene", "invalid", meta)).rejects.toThrow();
            for (const [key, value] of [
                ["scene_group_id", 65528],
                ["scene_id", 256],
                ["scene_id", -1],
                ["scene_id", 1.5],
            ] as const) {
                const converter = definition.toZigbee.find((c) => c.key?.includes(key) && c.endpoints?.includes(endpointName));
                await expect(converter.convertSet(ep, key, value, meta)).rejects.toThrow("out of range");
            }
        }
    });

    it("preserves all action names when decoding and propagates write/read errors", async () => {
        const {definition, device} = await fixture();
        const converter = definition.fromZigbee.find((c) => c.cluster === "h2ActionEvent");
        const suffixes = [
            "toggle",
            "brightness_move_up",
            "brightness_move_down",
            "brightness_stop",
            "color_temperature_cool",
            "color_temperature_warm",
            "color_temperature_move_cooler",
            "color_temperature_move_warmer",
            "color_temperature_stop",
            "on",
            "off",
            "scene",
        ];
        for (const ep of device.endpoints)
            for (let code = 1; code <= 12; code++) {
                expect(
                    converter.convert(definition, {endpoint: ep, data: {action: code, sequence: 1}} as never, vi.fn(), {}, {device} as never),
                ).toEqual({action: `${suffixes[code - 1]}_ch${ep.ID}`});
            }
        const setting = definition.toZigbee.find((c) => c.key?.includes("native_scene"));
        const meta = {device, mapped: definition, endpoint_name: "ch1"} as never;
        vi.mocked(device.getEndpoint(1).write).mockRejectedValueOnce(new Error("write failed"));
        await expect(setting.convertSet(device.getEndpoint(1), "native_scene", "ON", meta)).rejects.toThrow("write failed");
        vi.mocked(device.getEndpoint(1).read).mockRejectedValueOnce(new Error("read failed"));
        await expect(setting.convertGet(device.getEndpoint(1), "native_scene", meta)).rejects.toThrow("read failed");
    });
});
