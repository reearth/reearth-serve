import { fileStorageContract } from "../contract/file-storage";
import { MemoryFileStorage } from "./storage";

fileStorageContract(() => new MemoryFileStorage());
