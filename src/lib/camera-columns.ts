// Все поля камеры, кроме последнего кадра: при 40+ камерах кадры весят десятки мегабайт,
// и список камер грузился бы целиком вместе с ними
export const CAMERA_COLUMNS =
  'id,mall_id,zone_id,name,ip_address,port,username,password,rtsp_path,status,floor,is_active,last_frame_at,created_at,current_frame_url,snapshot_url,hls_url,zone_name,ai_enabled,ai_interval_sec,last_ai_check_at,position_x,position_y,updated_at,enabled_scenarios,face_check';
