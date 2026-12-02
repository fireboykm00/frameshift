"""Optional CPU inference. ONNX Runtime is imported only on first use."""
from functools import lru_cache

import cv2
import numpy as np


@lru_cache(maxsize=1)
def session(model):
    import onnxruntime as ort

    options=ort.SessionOptions()
    options.intra_op_num_threads=2
    options.inter_op_num_threads=1
    return ort.InferenceSession(str(model),sess_options=options,providers=['CPUExecutionProvider'])


def upscale(pixels, model, scale):
    try:
        net=session(model)
        spec=net.get_inputs()[0]
        h,w=pixels.shape[:2]
        if len(spec.shape)!=4 or spec.type!='tensor(float)' or spec.shape[1] not in (3,'channels',None):
            raise ValueError('Expected a float32 RGB NCHW model.')
        target_h,target_w=[dim if isinstance(dim,int) else src for dim,src in zip(spec.shape[2:],(h,w))]
        if not 1<=target_h<=512 or not 1<=target_w<=512:
            raise ValueError('Unsupported model input size.')
        image=cv2.resize(pixels,(target_w,target_h),interpolation=cv2.INTER_LINEAR) if (target_h,target_w)!=(h,w) else pixels
        result=net.run(None,{spec.name:np.ascontiguousarray(image.transpose(2,0,1)[None],dtype=np.float32)/255.})[0]
        if result.ndim!=4 or result.shape[:2]!=(1,3) or max(result.shape[2:])>2048 or not np.isfinite(result).all():
            raise ValueError('Unexpected model output.')
        output=np.rint(np.clip(result[0].transpose(1,2,0),0,1)*255).astype(np.uint8)
        return cv2.resize(output,(w*scale,h*scale),interpolation=cv2.INTER_CUBIC)
    except Exception as error:
        raise RuntimeError('Optional ONNX model failed.') from error