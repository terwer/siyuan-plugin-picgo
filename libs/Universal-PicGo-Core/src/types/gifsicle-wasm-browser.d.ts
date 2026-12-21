declare module "gifsicle-wasm-browser" {
  const gifsicle: {
    run(options: {
      input: { file: ArrayBuffer; name: string }[]
      command: string[]
    }): Promise<File[] | null>
  }
  export default gifsicle
}
