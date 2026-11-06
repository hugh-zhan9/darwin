# 达尔文雀应用图标

2026-11-06 用户选定：橙色达尔文雀、米白色脸部、深蓝色圆角底。
名字取自后续拟用的「达尔文」，当前应用名称和标识保持现状。

- `darwin-finch.png`：正式透明背景母图，保留圆角底与图标留白。
- `DarwinFinch.icns`：macOS 应用资源，包含 16、32、128、256、512 pt 各自的 1× / 2× 图像。

图像使用内置 imagegen 生成。定稿提示：保留已选图中雀鸟和深蓝色圆角底的形状、颜色、位置；仅移除外围浅灰展示背景和外部投影，输出透明背景单图。

`scripts/build-app.mjs` 将 ICNS 复制到应用的 `Contents/Resources`，并通过
`CFBundleIconFile` 引用。应用打包验收检查该引用与 ICNS 文件头。

重新导出 ICNS（macOS，项目根目录运行）：

```sh
icon_tmp=$(mktemp -d)
mkdir "$icon_tmp/DarwinFinch.iconset"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" assets/darwin-finch.png --out "$icon_tmp/DarwinFinch.iconset/icon_${size}x${size}.png"
  sips -z "$((size * 2))" "$((size * 2))" assets/darwin-finch.png --out "$icon_tmp/DarwinFinch.iconset/icon_${size}x${size}@2x.png"
done
iconutil -c icns "$icon_tmp/DarwinFinch.iconset" -o assets/DarwinFinch.icns
rm -r "$icon_tmp"
```
