/** Settings → Alarm check (Wave 2 spike, D21). The screen lives in components/AlarmCheck. */
import { AlarmCheck } from '@/components/AlarmCheck';
import { alarms } from '@/lib/alarms';

export default function AlarmCheckScreen() {
  return <AlarmCheck alarms={alarms} />;
}
