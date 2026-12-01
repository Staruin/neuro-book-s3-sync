/**
 * 插件静态描述：声明所有设置项，供设置窗口在激活前即可读取清单。
 */

import {ALL_SETTINGS, plugin} from "./shared/contracts";

export const descriptor = plugin.descriptor([...ALL_SETTINGS]);
