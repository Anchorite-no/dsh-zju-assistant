/** build.mjs 把 .css 当文本打进包里。 */
declare module '*.css' {
  const text: string
  export default text
}
