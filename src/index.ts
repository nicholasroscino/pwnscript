/**
 * pwnscript — public API surface.
 *
 *   import { process, remote, gdb, p64, u64, Elf, log } from 'pwnscript';
 */

export * from './packing';
export * from './log';

export { Tube, ByteAccumulator, EOFError, TimeoutError } from './tubes/tube';
export { process, ProcessTube, type ProcessOptions } from './tubes/process';
export { remote, RemoteTube } from './tubes/remote';

export { gdb, debug, attach, type GdbOptions } from './gdb';

export { Elf } from './elf/elf';
export { BinReader } from './elf/reader';
export type {
  ElfHeader,
  SectionHeader,
  Symbol,
  Reloc,
} from './elf/types';
