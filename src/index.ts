/**
 * pwnscript — public API surface.
 *
 *   import { process, remote, gdb, p64, u64, Elf, log } from 'pwnscript';
 */

export * from './packing';
export * from './log';

export { ByteAccumulator } from './tubes/buffer';
export { EOFError, TimeoutError } from './tubes/errors';
export { sleepSync } from './tubes/sync';
export { Tube, type TubeResult } from './tubes/tube';
export { process, ProcessTube, type ProcessOptions } from './tubes/process';
export { remote, RemoteTube } from './tubes/remote';

export { gdb, debug, attach, type GdbOptions } from './gdb';

export { Elf } from './elf/elf';
export { BinReader, readCString } from './elf/reader';
export type {
  ElfHeader,
  SectionHeader,
  Symbol,
  Reloc,
} from './elf/types';
