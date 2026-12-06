import OrphanNode from "./OrphanNode";
import RequirementNode from "./RequirementNode";

// Module-level so the object identity is stable across renders.
export const nodeTypes = { requirement: RequirementNode, orphan: OrphanNode };
