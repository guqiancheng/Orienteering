import { TacticalCanvasField, type TacticalCanvasFieldProps } from './TacticalCanvasField';

export type TopoBeamsBackgroundProps = TacticalCanvasFieldProps;

export function TopoBeamsBackground(props: TopoBeamsBackgroundProps) {
  return <TacticalCanvasField {...props} />;
}
