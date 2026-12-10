declare module "react-lazy-load-image-component" {
  import type { ComponentType, ReactNode } from "react";

  export const LazyLoadComponent: ComponentType<{
    children: ReactNode;
    placeholder?: ReactNode;
    visibleByDefault?: boolean;
    threshold?: number;
  }>;
}
