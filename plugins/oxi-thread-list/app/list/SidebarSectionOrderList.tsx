import type { ReactNode } from "react";
import { DndContext } from "@dnd-kit/core";
import {
  SortableContext,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import type { SidebarSectionId } from "../model/sidebar-section-id.js";
import type { ReorderDndContextProps } from "@/components/ui/use-reorder-dnd";
import { SectionBoundary } from "./SectionBoundary.js";

interface SidebarSectionOrderListProps {
  children: (sectionId: SidebarSectionId) => ReactNode;
  dndContextProps?: ReorderDndContextProps;
  order: readonly SidebarSectionId[];
  trailing?: ReactNode;
}

export function SidebarSectionOrderList({
  children,
  dndContextProps,
  order,
  trailing,
}: SidebarSectionOrderListProps) {
  const content = (
    <SortableContext items={[...order]} strategy={verticalListSortingStrategy}>
      <div className="space-y-4 max-md:pointer-coarse:space-y-8">
        {order.map((id) => (
          <SectionBoundary key={id}>
            <SectionContent id={id} renderSection={children} />
          </SectionBoundary>
        ))}
      </div>
    </SortableContext>
  );

  return dndContextProps ? (
    <DndContext {...dndContextProps}>
      {content}
      {trailing}
    </DndContext>
  ) : (
    content
  );
}

// Invoke the section renderer inside its boundary, including the render callback itself.
function SectionContent({ id, renderSection }: {
  id: SidebarSectionId;
  renderSection: SidebarSectionOrderListProps["children"];
}) {
  return renderSection(id);
}
