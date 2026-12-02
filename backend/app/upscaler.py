"""Robust subpixel fusion from the exact raw reference and adjacent raw frames."""
import cv2
import numpy as np

from .enhance import enhance


def compare(frame, neighbors, box, filters, mode, scale=4):
    if scale not in (2, 3, 4):
        raise ValueError('Unsupported zoom scale.')
    h,w=frame.pixels.shape[:2]
    x=max(0,min(w-1,int(box['x'])))
    y=max(0,min(h-1,int(box['y'])))
    width=max(1,min(320,w-x,int(box['width'])))
    height=max(1,min(320,h-y,int(box['height'])))
    raw=frame.pixels[y:y+height,x:x+width].copy()
    size=width*scale,height*scale
    baseline=cv2.resize(raw,size,interpolation=cv2.INTER_CUBIC)
    if mode == 'single' or min(width,height)<12:
        return raw,baseline,cv2.resize(enhance(raw,filters),size,interpolation=cv2.INTER_LANCZOS4),1
    a,b=max(0,x-12),max(0,y-12)
    c,d=min(w,x+width+12),min(h,y+height+12)
    ref_patch=frame.pixels[b:d,a:c]
    ref_gray=cv2.cvtColor(ref_patch,cv2.COLOR_RGB2GRAY)
    up_size=(c-a)*scale,(d-b)*scale
    cut=np.s_[(y-b)*scale:(y-b+height)*scale,(x-a)*scale:(x-a+width)*scale]
    ref=cv2.resize(ref_patch,up_size,interpolation=cv2.INTER_LANCZOS4)[cut].copy()
    if ref_gray.std()<4:
        return raw,baseline,enhance(ref,filters),1
    ref16=ref.astype(np.uint16)
    sums=ref16.copy()
    low, high = ref.copy(), ref.copy()
    weights=np.ones((size[1],size[0],1),dtype=np.uint8)
    used,seen=1,set()
    for other in reversed(neighbors):
        if used>=8 or other.generation!=frame.generation or not frame.number-8<=other.number<frame.number or other.number in seen or other.pixels.shape!=frame.pixels.shape:
            continue
        seen.add(other.number)
        candidate=other.pixels[b:d,a:c]
        gray=cv2.cvtColor(candidate,cv2.COLOR_RGB2GRAY)
        try:
            score, warp=cv2.findTransformECC(ref_gray,gray,np.eye(2,3,dtype=np.float32),cv2.MOTION_TRANSLATION,
                    (cv2.TERM_CRITERIA_COUNT|cv2.TERM_CRITERIA_EPS,25,.001),None,5)
        except cv2.error:
            continue
        if not np.isfinite(score) or score<.88 or not np.isfinite(warp).all() or max(abs(warp[:,2]))>8:
            continue
        warp[:,2]*=scale
        enlarged=cv2.resize(candidate,up_size,interpolation=cv2.INTER_LANCZOS4)
        aligned=cv2.warpAffine(enlarged,warp,up_size,flags=cv2.INTER_LINEAR|cv2.WARP_INVERSE_MAP,borderMode=cv2.BORDER_REFLECT_101)[cut]
        valid=(cv2.absdiff(ref,aligned).max(axis=2)<28)
        dx, dy = warp[:,2]
        # Any sample that came from the temporary reflected border is not an observation.
        left, top = (x-a)*scale, (y-b)*scale
        valid &= ((np.arange(size[0]) + left + dx >= 0) & (np.arange(size[0]) + left + dx <= up_size[0]-1))[None, :]
        valid &= ((np.arange(size[1]) + top + dy >= 0) & (np.arange(size[1]) + top + dy <= up_size[1]-1))[:, None]
        if valid.mean()<.8:
            continue
        sums+=aligned*valid[...,None]
        np.minimum(low, aligned, out=low, where=valid[...,None])
        np.maximum(high, aligned, out=high, where=valid[...,None])
        weights+=valid[...,None]
        used+=1
    # Trim both extremes where we have enough support; otherwise keep the
    # reference weighted twice. Never substitute a reflected pixel at the edge.
    trim=weights>=5
    numerator=np.where(trim, sums-low-high, sums+ref16)
    denominator=np.where(trim, weights-2, weights+1)
    enhanced=enhance(((numerator+denominator//2)//denominator).astype(np.uint8),filters)
    return raw,baseline,enhanced,used