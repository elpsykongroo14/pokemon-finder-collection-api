//"import text from './file?raw'": Vite (which Vitest runs on) turns any file
//into a string of its contents. TypeScript does not know that convention, so
//this tells it that such an import is a string. tests only.
declare module "*?raw" {
  const content: string;
  export default content;
}
