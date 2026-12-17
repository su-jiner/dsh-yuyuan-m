// CSS Modules 的类型声明，让 tsdown 打包 .css 导入时能过类型检查。

declare module '*.module.css' {
  const classes: Record<string, string>
  export default classes
}
