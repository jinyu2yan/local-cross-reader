// 精简版 parsexml：把 XML 解析成 mobi-parser 期望的 xml2js 风格结构
// 仅实现 mobi-parser 用到的部分，避免引入 path-browserify / events / sax 等额外依赖

function normalize(node) {
  if (!node || !node.tagName) return null;
  const obj = { '#name': node.tagName };
  const attrs = node.attributes || [];
  if (attrs.length) {
    obj.$ = {};
    for (const attr of attrs) obj.$[attr.name] = attr.value;
  }
  const children = [];
  let text = '';
  for (const child of Array.from(node.childNodes || [])) {
    if (child.nodeType === 3) {
      text += child.nodeValue || '';
    } else if (child.nodeType === 1) {
      const name = child.tagName;
      const value = normalize(child);
      if (value) {
        (obj[name] = obj[name] || []).push(value);
        children.push(value);
      }
    }
  }
  obj._ = text.trim();
  obj.children = children;
  return obj;
}

export async function parsexml(str) {
  const doc = new DOMParser().parseFromString(String(str), 'application/xml');
  const root = doc.documentElement;
  const result = {};
  if (root) result[root.tagName] = normalize(root);
  return result;
}
