# 设备铭牌核验语言的冲突解释与协作改正

照片与表格均为合成。immutable 只能作为事实，owner 标记可批准的字段。成本向量依次为停机、改铭牌和补证，三个维度分别保留。照片发生时间和入库动作的时间分别记录。

资料目录 inputs 包含 site.rules、evidence.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
