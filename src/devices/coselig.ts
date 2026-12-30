import {Zcl} from "zigbee-herdsman";
import * as m from "../lib/modernExtend";
import type {Configure, DefinitionWithExtend, DummyDevice, ModernExtend, Zh} from "../lib/types";
import * as utils from "../lib/utils";

interface H2ActionEventCluster {
    attributes: never;
    commands: {actionEvent: {action: number; sequence: number}};
    commandResponses: never;
}

interface H2SceneConfigCluster {
    attributes: {nativeScene: number; groupId: number; sceneId: number};
    commands: never;
    commandResponses: never;
}

/** Scene settings of one channel, only available on firmware that has the 0xfc11 cluster. */
function sceneSettings(endpointName: string, endpointId: number): ModernExtend[] {
    const supported = (device: Zh.Device | DummyDevice): boolean =>
        utils.isDummyDevice(device) || !!device.getEndpoint(endpointId)?.supportsInputCluster(0xfc11);
    const common = {
        cluster: "h2SceneConfig" as const,
        zigbeeCommandOptions: {manufacturerCode: 0xf1a5},
        entityCategory: "config" as const,
        reporting: {min: 0, max: "1_HOUR" as const, change: 0},
    };
    const extensions = [
        m.binary<"h2SceneConfig", H2SceneConfigCluster>({
            ...common,
            name: "native_scene",
            label: "Scene Enable",
            endpointName,
            attribute: "nativeScene",
            valueOn: ["ON", 1],
            valueOff: ["OFF", 0],
            description: "Enable scene recall",
        }),
        m.numeric<"h2SceneConfig", H2SceneConfigCluster>({
            ...common,
            name: "scene_group_id",
            label: "Group ID",
            endpointNames: [endpointName],
            attribute: "groupId",
            valueMin: 0,
            valueMax: 65527,
            valueStep: 1,
            description: "Group ID (0 = disabled)",
        }),
        m.numeric<"h2SceneConfig", H2SceneConfigCluster>({
            ...common,
            name: "scene_id",
            label: "Scene ID",
            endpointNames: [endpointName],
            attribute: "sceneId",
            valueMin: 0,
            valueMax: 255,
            valueStep: 1,
            description: "Scene ID to recall",
        }),
    ];
    return extensions.map(
        (extension): ModernExtend => ({
            ...extension,
            exposes: [
                (device, options) =>
                    supported(device)
                        ? (extension.exposes ?? []).flatMap((expose) => (typeof expose === "function" ? expose(device, options) : [expose]))
                        : [],
            ],
            configure: (extension.configure ?? []).map(
                (configure): Configure =>
                    async (device, coordinatorEndpoint, definition) => {
                        if (supported(device)) await configure(device, coordinatorEndpoint, definition);
                    },
            ),
            toZigbee: (extension.toZigbee ?? []).map((converter) => ({
                ...converter,
                endpoints: [endpointName],
                convertSet: async (entity, key, value, meta) => {
                    if (!supported(meta.device))
                        throw new Error("Native scenes require firmware with the 0xfc11 config cluster; re-interview after upgrading");
                    if (key === "native_scene" && value !== "ON" && value !== "OFF") throw new Error("native_scene must be ON or OFF");
                    if (
                        key !== "native_scene" &&
                        (!Number.isInteger(value) || (value as number) < 0 || (value as number) > (key === "scene_group_id" ? 65527 : 255))
                    )
                        throw new Error("Scene setting out of range");
                    await converter.convertSet(entity, key, value, meta);
                    await converter.convertGet(entity, key, meta);
                    // Publish actual readResponse/report state, not an optimistic echo.
                },
                convertGet: async (entity, key, meta) => {
                    if (!supported(meta.device)) throw new Error("Native scenes are not supported by this endpoint");
                    await converter.convertGet(entity, key, meta);
                },
            })),
            isModernExtend: true,
        }),
    );
}

function switchExtend(endpoints: Record<string, number>): ModernExtend[] {
    return [
        m.deviceEndpoints({endpoints}),
        m.deviceAddCustomCluster("h2ActionEvent", {
            name: "h2ActionEvent",
            ID: 0xfc10,
            attributes: {},
            commands: {
                actionEvent: {
                    name: "actionEvent",
                    ID: 0x00,
                    parameters: [
                        {name: "action", type: Zcl.DataType.UINT8},
                        {name: "sequence", type: Zcl.DataType.UINT16},
                    ],
                },
            },
            commandsResponse: {},
        }),
        m.deviceAddCustomCluster("h2SceneConfig", {
            name: "h2SceneConfig",
            ID: 0xfc11,
            manufacturerCode: 0xf1a5,
            attributes: {
                nativeScene: {name: "nativeScene", ID: 0x0000, type: Zcl.DataType.BOOLEAN, manufacturerCode: 0xf1a5, write: true},
                groupId: {name: "groupId", ID: 0x0001, type: Zcl.DataType.UINT16, manufacturerCode: 0xf1a5, write: true},
                sceneId: {name: "sceneId", ID: 0x0002, type: Zcl.DataType.UINT8, manufacturerCode: 0xf1a5, write: true},
            },
            commands: {},
            commandsResponse: {},
        }),
        ...Object.keys(endpoints).map((endpointName) =>
            m.enumLookup({
                name: "mode",
                label: "Input Mode",
                endpointName,
                cluster: "genMultistateValue",
                attribute: "presentValue",
                lookup: {button_multi: 0, button_toggle: 1, button_scene: 2, rocker_toggle: 3, rocker_follow: 4, rocker_reverse: 5},
                description: "Input mode of the channel",
                reporting: {min: 0, max: "1_HOUR", change: 0},
                entityCategory: "config",
            }),
        ),
        ...Object.entries(endpoints).flatMap(([name, id]) => sceneSettings(name, id)),
        m.actionEnumLookup<"h2ActionEvent", H2ActionEventCluster, ["commandActionEvent"]>({
            cluster: "h2ActionEvent",
            commands: ["commandActionEvent"],
            attribute: "action",
            endpointNames: Object.keys(endpoints),
            actionLookup: {
                toggle: 1,
                brightness_move_up: 2,
                brightness_move_down: 3,
                brightness_stop: 4,
                color_temperature_cool: 5,
                color_temperature_warm: 6,
                color_temperature_move_cooler: 7,
                color_temperature_move_warmer: 8,
                color_temperature_stop: 9,
                on: 10,
                off: 11,
                scene: 12,
            },
        }),
    ];
}

export const definitions: DefinitionWithExtend[] = [
    {
        zigbeeModel: ["H2-ZB-SW-V1"],
        model: "H2-ZB-SW-V1",
        vendor: "Coselig",
        description: "Four-channel switch",
        ota: true,
        extend: switchExtend({ch1: 1, ch2: 2, ch3: 3, ch4: 4}),
    },
    {
        zigbeeModel: ["H2-ZB-SW-V1-6CH"],
        model: "H2-ZB-SW-V1-6CH",
        vendor: "Coselig",
        description: "Six-channel switch",
        ota: true,
        extend: switchExtend({ch1: 1, ch2: 2, ch3: 3, ch4: 4, ch5: 5, ch6: 6}),
    },
];
